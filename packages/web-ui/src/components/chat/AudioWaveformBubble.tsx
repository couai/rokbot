import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Captions, Check, Copy, Download, Loader2, Pause, Play, RefreshCw } from 'lucide-react';
import { bi } from '@/lib/i18n';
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
      await navigator.clipboard?.writeText(transcript);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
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
  onTap,
  heightClass = 'h-5',
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const pointerStartRef = useRef<{ x: number; y: number; dragged: boolean } | null>(null);
  const suppressNextClickRef = useRef(false);

  const ratioFromClientX = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    pointerStartRef.current = { x: e.clientX, y: e.clientY, dragged: false };
    suppressNextClickRef.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (!onTap && onSeekRatio) {
      draggingRef.current = true;
      onSeekRatio(ratioFromClientX(e.clientX));
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start || !onSeekRatio) return;
    if (!start.dragged && Math.abs(e.clientX - start.x) >= 6) {
      start.dragged = true;
      draggingRef.current = true;
    }
    if (draggingRef.current) {
      onSeekRatio(ratioFromClientX(e.clientX));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (draggingRef.current || start?.dragged) {
      suppressNextClickRef.current = true;
    }
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const clamped = Math.min(1, Math.max(0, progress));

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={onSeekRatio || onTap ? 0 : undefined}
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
        onSeekRatio || onTap ? 'cursor-pointer' : ''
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
                  : 'bg-current opacity-30'
                : active
                  ? 'bg-[var(--rok-blue-accent)]'
                  : playing
                    ? 'bg-[var(--rok-text-muted)]/45'
                    : 'bg-[var(--rok-text-muted)]/35'
            } ${onSeekRatio || onTap ? 'cursor-pointer' : ''}`}
          />
        );
      })}
    </div>
  );
};

export class AudioPlaybackCoordinator {
  private activeId: string | null = null;
  private entries = new Map<string, { pause: () => void; play: () => void }>();
  private order: string[] = [];

  register(id: string, handlers: { pause: () => void; play: () => void }): () => void {
    if (!this.entries.has(id)) {
      this.order.push(id);
    }
    this.entries.set(id, handlers);
    return () => {
      this.entries.delete(id);
      this.order = this.order.filter((x) => x !== id);
      if (this.activeId === id) {
        this.activeId = null;
      }
    };
  }

  activate(id: string): void {
    if (this.activeId && this.activeId !== id) {
      const prev = this.entries.get(this.activeId);
      prev?.pause();
    }
    this.activeId = id;
  }

  deactivate(id: string): void {
    if (this.activeId === id) {
      this.activeId = null;
    }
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

  getActiveId(): string | null {
    return this.activeId;
  }

  reset(): void {
    this.activeId = null;
    this.entries.clear();
    this.order = [];
  }
}

export const audioPlaybackCoordinator = new AudioPlaybackCoordinator();

export interface AudioWaveformBubbleProps {
  src: string;
  name: string;
  isUser?: boolean;
  durationMs?: number;
  peaks?: number[];
  voiceMemo?: boolean;
  transcript?: string;
  lang?: import('@/lib/i18n').Lang;
  onOpenTranscript?: () => void;
  onDownload?: () => void;
}

export const AudioWaveformBubble: React.FC<AudioWaveformBubbleProps> = ({
  src,
  name,
  isUser = false,
  durationMs,
  peaks,
  voiceMemo = false,
  transcript,
  lang = 'zh',
  onOpenTranscript,
  onDownload,
}) => {
  const instanceId = useId();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [karaokeOpen, setKaraokeOpen] = useState(false);
  const [autoPlayNext, setAutoPlayNext] = useState(false);
  const autoPlayNextRef = useRef(false);
  autoPlayNextRef.current = autoPlayNext;
  const [duration, setDuration] = useState(() =>
    durationMs && Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : 0,
  );
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState<WaveformSpeed>(1);
  const [inlineModalOpen, setInlineModalOpen] = useState(false);
  const [ttsPlaying, setTtsPlaying] = useState(false);
  const speedRef = useRef<WaveformSpeed>(1);
  speedRef.current = speed;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const srcRef = useRef(src);
  srcRef.current = src;

  const pauseInstance = useCallback(() => {
    const el = audioRef.current;
    if (el && !el.paused) {
      el.pause();
    }
    setPlaying(false);
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setTtsPlaying(false);
  }, []);

  const startInstance = useCallback(() => {
    const curSrc = srcRef.current;
    const curTranscript = transcriptRef.current;
    const isTts = Boolean(voiceMemo && !curSrc && curTranscript && curTranscript.trim().length > 0);
    if (isTts && curTranscript) {
      if (
        typeof window !== 'undefined' &&
        'speechSynthesis' in window &&
        typeof SpeechSynthesisUtterance !== 'undefined'
      ) {
        const utt = new SpeechSynthesisUtterance(curTranscript);
        utt.rate = speedRef.current;
        utt.onend = () => {
          setTtsPlaying(false);
          audioPlaybackCoordinator.deactivate(instanceId);
          if (autoPlayNextRef.current) {
            audioPlaybackCoordinator.playNext(instanceId);
          }
        };
        utt.onerror = () => {
          setTtsPlaying(false);
          audioPlaybackCoordinator.deactivate(instanceId);
        };
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utt);
        setTtsPlaying(true);
      } else {
        setTtsPlaying(true);
      }
      return;
    }
    const el = audioRef.current;
    if (!el || !curSrc) return;
    setAudioError(false);
    el.playbackRate = speedRef.current;
    void el.play().catch(() => {
      setAudioError(true);
      setPlaying(false);
      audioPlaybackCoordinator.deactivate(instanceId);
    });
  }, [instanceId, voiceMemo]);

  useEffect(() => {
    return audioPlaybackCoordinator.register(instanceId, {
      pause: pauseInstance,
      play: startInstance,
    });
  }, [instanceId, pauseInstance, startInstance]);

  useEffect(() => {
    setAudioError(false);
  }, [src]);

  useEffect(() => {
    if (durationMs && Number.isFinite(durationMs) && durationMs > 0) {
      setDuration((prev) => (prev > 0 ? prev : durationMs / 1000));
    }
  }, [durationMs]);

  useEffect(() => {
    return () => {
      if (ttsPlaying && typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [ttsPlaying]);

  const resolvedBars = useMemo(() => resampleWaveformBars(peaks, 44), [peaks]);
  const isTextOnlyTts = Boolean(voiceMemo && !src && transcript && transcript.trim().length > 0);
  const canPlay = Boolean(src || isTextOnlyTts);
  const effectivePlaying = playing || ttsPlaying;

  const togglePlay = () => {
    if (isTextOnlyTts && transcript) {
      if (ttsPlaying) {
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
          window.speechSynthesis.cancel();
        }
        setTtsPlaying(false);
        audioPlaybackCoordinator.deactivate(instanceId);
        return;
      }
      audioPlaybackCoordinator.activate(instanceId);
      startInstance();
      return;
    }
    const el = audioRef.current;
    if (!el || !src) return;
    setAudioError(false);
    if (el.paused) {
      audioPlaybackCoordinator.activate(instanceId);
      el.playbackRate = speed;
      void el.play().catch(() => {
        setAudioError(true);
        setPlaying(false);
        audioPlaybackCoordinator.deactivate(instanceId);
      });
    } else {
      el.pause();
      audioPlaybackCoordinator.deactivate(instanceId);
    }
  };

  const retryAudioLoad = () => {
    const el = audioRef.current;
    if (!el || !src) return;
    setAudioError(false);
    audioPlaybackCoordinator.activate(instanceId);
    el.load();
    el.playbackRate = speed;
    void el.play().catch(() => {
      setAudioError(true);
      setPlaying(false);
      audioPlaybackCoordinator.deactivate(instanceId);
    });
  };

  const handleCycleSpeed = () => {
    const next = cycleWaveformSpeed(speed);
    setSpeed(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const seekByRatio = (ratio: number) => {
    const el = audioRef.current;
    if (!el || !src) return;
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration;
    if (!total) return;
    const target = Math.min(total, Math.max(0, ratio * total));
    el.currentTime = target;
    setCurrentTime(target);
  };

  const handleWaveformTap =
    onOpenTranscript ?? (transcript !== undefined || voiceMemo ? () => setInlineModalOpen(true) : undefined);

  const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;
  const karaokeWords = useMemo(
    () => (transcript ? segmentTranscriptWords(transcript) : []),
    [transcript],
  );
  const nonSpaceIndices = useMemo(() => {
    const map: number[] = [];
    let count = 0;
    for (const seg of karaokeWords) {
      if (/^\s+$/.test(seg)) {
        map.push(-1);
      } else {
        map.push(count);
        count += 1;
      }
    }
    return { map, total: count };
  }, [karaokeWords]);
  const activeWordCount =
    nonSpaceIndices.total > 0 ? Math.round(progress * nonSpaceIndices.total) : 0;

  if (voiceMemo) {
    const remainingSec = duration > 0 ? Math.max(0, duration - currentTime) : currentTime;
    const countdownText = formatMediaClock(remainingSec);

    return (
      <>
        <div
          data-testid="audio-waveform-bubble"
          data-voice-memo="true"
          data-pellet="true"
          data-tts-fallback={isTextOnlyTts ? 'true' : undefined}
          className="flex flex-col rounded-[26px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs min-w-[260px] max-w-[360px] px-2.5 py-1.5"
        >
          {src && (
            <audio
              ref={audioRef}
              src={src}
              preload="metadata"
              onLoadedMetadata={(e) => {
                const d = e.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) setDuration(d);
              }}
              onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
              onPlay={() => {
                audioPlaybackCoordinator.activate(instanceId);
                setAudioError(false);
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

          <div className="flex items-center gap-2">
            {/* 38px ghost play button */}
            <button
              type="button"
              data-testid="audio-waveform-play-btn"
              onClick={togglePlay}
              disabled={!canPlay}
              aria-label={effectivePlaying ? 'Pause' : 'Play'}
              className="w-[38px] h-[38px] rounded-full bg-transparent hover:bg-black/5 dark:hover:bg-white/10 flex items-center justify-center shrink-0 cursor-pointer transition active:scale-95 disabled:opacity-40 disabled:cursor-default"
            >
              {effectivePlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
            </button>

            <div
              className={`flex-1 min-w-0 overflow-hidden ${handleWaveformTap ? 'cursor-pointer' : ''}`}
              title={handleWaveformTap ? bi('点击查看语音转文字', 'Tap for transcript', lang) : undefined}
            >
              <WaveformScrubBars
                progress={progress}
                bars={resolvedBars}
                label={name}
                playing={effectivePlaying}
                tone="accent"
                onSeekRatio={src ? seekByRatio : undefined}
                onTap={handleWaveformTap}
              />
            </div>

            {/* Vertical speed + clean m:ss countdown */}
            <div className="flex flex-col items-end justify-center gap-0.5 shrink-0">
              <button
                type="button"
                data-testid="audio-waveform-speed-btn"
                onClick={handleCycleSpeed}
                className="h-5 px-1.5 rounded-full text-[10px] font-mono tabular-nums font-semibold cursor-pointer bg-[var(--rok-bg-surface-2)] hover:opacity-80 transition"
              >
                {formatWaveformSpeed(speed)}
              </button>
              <span
                data-testid="audio-waveform-timer"
                className="text-[10.5px] font-mono tabular-nums text-[var(--rok-text-muted)] leading-tight"
              >
                {countdownText}
              </span>
            </div>

            {(transcript || handleWaveformTap) && (
              <button
                type="button"
                data-testid="voice-memo-karaoke-toggle"
                aria-pressed={karaokeOpen}
                aria-label={bi('切换字幕', 'Toggle inline transcript', lang)}
                title={bi('字幕', 'Transcript', lang)}
                onClick={() => {
                  if (transcript) {
                    setKaraokeOpen((v) => !v);
                  } else {
                    handleWaveformTap?.();
                  }
                }}
                className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition ${
                  karaokeOpen ? 'bg-[var(--rok-bg-surface-2)]' : 'hover:bg-[var(--rok-bg-surface-2)] opacity-75'
                }`}
              >
                <Captions className="w-3.5 h-3.5" />
              </button>
            )}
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
            <div
              data-testid="voice-memo-error-row"
              className="mt-1 flex items-center justify-between gap-2 px-2 py-1 rounded-[10px] bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] text-[11.5px]"
            >
              <span>{bi('音频加载失败', 'Audio playback failed', lang)}</span>
              <button
                type="button"
                data-testid="voice-memo-retry-btn"
                onClick={retryAudioLoad}
                className="inline-flex items-center gap-1 font-semibold underline cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{bi('重试', 'Retry', lang)}</span>
              </button>
            </div>
          )}

          {/* Expandable inline transcript well with divider & bottom scroll-fade mask */}
          {karaokeOpen && karaokeWords.length > 0 && (
            <div
              data-testid="voice-memo-karaoke-view"
              className="mt-1.5 pt-2 px-2 pb-2 border-t border-[var(--rok-border-subtle)] max-h-[140px] overflow-y-auto rok-transcript-well-mask text-[13px] leading-[1.5] select-text"
            >
              {karaokeWords.map((seg, idx) => {
                const tokenIdx = nonSpaceIndices.map[idx]!;
                if (tokenIdx < 0) return <React.Fragment key={idx}>{seg}</React.Fragment>;
                const isSpoken = tokenIdx < activeWordCount;
                const wordRatio =
                  nonSpaceIndices.total > 0
                    ? Math.min(1, Math.max(0, (tokenIdx + 0.25) / nonSpaceIndices.total))
                    : 0;
                return (
                  <button
                    key={idx}
                    type="button"
                    data-testid={`karaoke-word-${tokenIdx}`}
                    onClick={() => {
                      if (src) seekByRatio(wordRatio);
                    }}
                    className={`inline p-0 m-0 border-0 bg-transparent text-left cursor-pointer rounded-[4px] transition ${
                      isSpoken
                        ? 'font-semibold text-[var(--rok-text-primary)] bg-[var(--rok-blue-accent)]/12'
                        : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                    }`}
                  >
                    {seg}
                  </button>
                );
              })}
            </div>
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
            preload="metadata"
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
