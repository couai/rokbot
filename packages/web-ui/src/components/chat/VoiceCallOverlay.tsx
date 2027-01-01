import React, { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronDown,
  Eye,
  EyeOff,
  Maximize2,
  MessageSquareText,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  Send,
  Settings,
  Square,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import {
  MicActivityMonitor,
  VOICE_MAX_REDIAL_ATTEMPTS,
  classifyMicError,
  computeRedialDelayMs,
  describeMicFault,
  prewarmAudioContext,
  type MicFaultKind,
} from '@/lib/voice-diagnostics';
import {
  ClientSilenceVad,
  DEFAULT_VAD_SILENCE_MS,
  SoftwareMicAgc,
  VOICE_PCM_SAMPLE_RATE,
  VOICE_VAD_PACING_OPTIONS,
  computePcmRms,
  ensureVoiceWorkletModule,
  mixInputChannelsToMono,
  resolveVoiceVadPacing,
  type VoiceVadPacing,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
  playVoiceChime,
  resampleFloat32To24kHz,
} from '@/lib/voice-audio';
import {
  acquireMicStream,
  getVadThresholdsForSensitivity,
  listAudioInputDevices,
  readMicPreferences,
  subscribeMicPreferences,
  writeMicPreferences,
  type AudioInputDeviceOption,
  type MicPreferences,
  type MicSensitivityPreset,
} from '@/lib/mic-capture';
import { generateNonce, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { getDesktopBridge, type DesktopCallBarState } from '@/transport/desktop-bridge';
import { useUiStore, type VoiceCallPhase } from '@/stores/ui-store';
import { api } from '@/transport';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

/** Provided as `true` by `WorkspacePage` so `ChatPane` avoids mounting a duplicate overlay. */
export const VoiceCallHostContext = createContext(false);

type VoiceCallActivity = 'quiet' | 'caller-speaking' | 'agent-thinking' | 'agent-speaking';

export interface VoiceTranscriptLine {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestampMs?: number;
}

/**
 * Appends a finalized voice turn while preserving alternating history across barge-in
 * and deduplicating repeated events (`audio_transcript.done` + `response.done`) for the same turn.
 */
export function appendVoiceTranscriptLine(
  prev: readonly VoiceTranscriptLine[],
  next: VoiceTranscriptLine,
): VoiceTranscriptLine[] {
  const cleanText = next.text.trim();
  if (!cleanText) return [...prev];
  const existingIdx = prev.findIndex((item) => item.id === next.id && item.role === next.role);
  if (existingIdx >= 0) {
    const existing = prev[existingIdx]!;
    if (existing.text === cleanText) return [...prev];
    const updated = [...prev];
    updated[existingIdx] = {
      ...existing,
      text: cleanText.length >= existing.text.length ? cleanText : existing.text,
    };
    return updated;
  }
  const last = prev[prev.length - 1];
  if (last && last.role === next.role && last.text === cleanText) {
    return [...prev];
  }
  return [...prev.slice(-29), { ...next, text: cleanText }];
}

interface VoiceOptionPill {
  id: string;
  label: string;
  language?: string;
}

const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0] as const;

const VOICE_LANGUAGES = [
  { code: 'auto', zh: '自动', en: 'Auto' },
  { code: 'zh-CN', zh: '中文', en: 'Chinese' },
  { code: 'en-US', zh: 'English', en: 'English' },
  { code: 'ja-JP', zh: '日本語', en: 'Japanese' },
  { code: 'ko-KR', zh: '한국어', en: 'Korean' },
  { code: 'es-ES', zh: 'Español', en: 'Spanish' },
  { code: 'fr-FR', zh: 'Français', en: 'French' },
  { code: 'de-DE', zh: 'Deutsch', en: 'German' },
] as const;

const CURATED_TTS_VOICES: Array<{ id: string; name: string; language: string }> = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 女声', language: 'zh-CN' },
  { id: 'zh-CN-YunxiNeural', name: '云希 · 男声', language: 'zh-CN' },
  { id: 'zh-CN-YunjianNeural', name: '云健 · 沉稳', language: 'zh-CN' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 清新', language: 'zh-CN' },
  { id: 'alloy', name: 'Alloy', language: 'en' },
  { id: 'nova', name: 'Nova', language: 'en' },
  { id: 'shimmer', name: 'Shimmer', language: 'en' },
  { id: 'echo', name: 'Echo', language: 'en' },
  { id: 'fable', name: 'Fable', language: 'en' },
  { id: 'onyx', name: 'Onyx', language: 'en' },
];

export function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatSpeedChip(spd: number): string {
  if (spd === 1) return '1×';
  if (spd === 2) return '2×';
  return `${spd}×`;
}

interface StoredVoicePref {
  voiceId: string;
  speed: number;
  language?: string;
  vadPacing?: VoiceVadPacing;
}

function turnDetectionForPacing(
  pacing: VoiceVadPacing,
  sensitivity: MicSensitivityPreset = 'auto',
): Record<string, unknown> | null {
  const opt = VOICE_VAD_PACING_OPTIONS.find((o) => o.id === pacing) ?? VOICE_VAD_PACING_OPTIONS[1]!;
  if (opt.silenceMs === null) return null;
  const th = getVadThresholdsForSensitivity(sensitivity);
  return {
    type: 'server_vad',
    silence_duration_ms: opt.silenceMs,
    threshold: th.hostSpeechThreshold,
    silence_threshold: th.hostSilenceThreshold,
  };
}

function silenceMsForPacing(pacing: VoiceVadPacing): number {
  const opt = VOICE_VAD_PACING_OPTIONS.find((o) => o.id === pacing) ?? VOICE_VAD_PACING_OPTIONS[1]!;
  return opt.silenceMs ?? DEFAULT_VAD_SILENCE_MS;
}

function clampVoiceSpeed(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 1.0;
  return Math.round(Math.min(2.0, Math.max(0.5, n)) * 100) / 100;
}

function voicePrefStorageKey(hostId: string | null, agentId: string): string {
  return `rb:${hostId ?? 'default'}:voicePref:${agentId}`;
}

function readStoredVoicePref(hostId: string | null, agentId: string): StoredVoicePref | null {
  try {
    const raw = localStorage.getItem(voicePrefStorageKey(hostId, agentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredVoicePref>;
    return {
      voiceId: typeof parsed.voiceId === 'string' ? parsed.voiceId : '',
      speed: clampVoiceSpeed(parsed.speed ?? 1.0),
      language: typeof parsed.language === 'string' ? parsed.language : 'auto',
      vadPacing: resolveVoiceVadPacing(parsed.vadPacing),
    };
  } catch {
    return null;
  }
}

function writeStoredVoicePref(hostId: string | null, agentId: string, pref: StoredVoicePref): void {
  try {
    localStorage.setItem(voicePrefStorageKey(hostId, agentId), JSON.stringify(pref));
  } catch {
    // ignore storage errors
  }
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const clean = b64.replace(/^data:[^;]+;base64,/i, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function base64ToAudioUrl(b64: string, mimeType: string): { url: string; revoke: boolean } {
  const clean = b64.replace(/^data:[^;]+;base64,/i, '');
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    try {
      const bin = atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: mimeType || 'audio/mpeg' });
      return { url: URL.createObjectURL(blob), revoke: true };
    } catch {
      // fall back to data URI
    }
  }
  return { url: `data:${mimeType || 'audio/mpeg'};base64,${clean}`, revoke: false };
}

function measureAnalyserLevel(analyser: AnalyserNode | null, buf: Uint8Array | null): number | null {
  if (!analyser || !buf) return null;
  try {
    if (typeof analyser.getByteTimeDomainData === 'function') {
      analyser.getByteTimeDomainData(buf as Uint8Array<ArrayBuffer>);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i += 1) {
        const centered = ((buf[i] ?? 128) - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, buf.length));
      return Math.max(0.06, Math.min(1, rms * 3.5));
    }
    if (typeof analyser.getByteFrequencyData === 'function') {
      analyser.getByteFrequencyData(buf as Uint8Array<ArrayBuffer>);
      let sum = 0;
      for (let i = 0; i < buf.length; i += 1) sum += buf[i] ?? 0;
      const avg = sum / Math.max(1, buf.length) / 255;
      return Math.max(0.06, Math.min(1, avg * 2.2));
    }
  } catch {
    // ignore analyser errors
  }
  return null;
}

const ThinActivityTrack: React.FC<{
  phase: VoiceCallPhase;
  activity: VoiceCallActivity;
  level: number;
  muted: boolean;
}> = ({ phase, activity, level, muted }) => {
  const activeRatio =
    phase === 'failed' || (muted && activity !== 'agent-speaking')
      ? 0.12
      : activity === 'agent-speaking'
        ? Math.min(0.96, Math.max(0.24, 0.24 + level * 0.72))
        : activity === 'caller-speaking'
          ? Math.min(0.92, Math.max(0.22, level))
          : activity === 'agent-thinking'
            ? 0.42
            : phase === 'live'
              ? Math.min(0.45, Math.max(0.22, level))
              : 0.24;

  const barColor =
    phase === 'failed'
      ? 'bg-[var(--rok-danger)]'
      : phase === 'reconnecting'
        ? 'bg-amber-500'
        : muted && activity !== 'agent-speaking'
          ? 'bg-[var(--rok-text-muted)]/45'
          : activity === 'caller-speaking'
            ? 'bg-[#10B981]'
            : 'bg-[#14B8A6]';

  const offsetPct =
    activity === 'agent-thinking' || phase === 'connecting' || phase === 'reconnecting'
      ? '28%'
      : '16%';

  return (
    <div
      data-testid="voice-call-level-bar"
      data-activity={activity}
      data-muted={muted ? 'true' : 'false'}
      aria-label="Voice activity waveform"
      className="relative h-[3px] w-full rounded-full bg-[var(--rok-border-subtle)]/80 overflow-hidden"
    >
      <div
        className={`absolute top-0 bottom-0 rounded-full transition-all duration-100 ${barColor} ${
          activity === 'agent-thinking' || phase === 'connecting' ? 'animate-pulse' : ''
        }`}
        style={{
          left: offsetPct,
          width: `${Math.round(activeRatio * 68)}%`,
        }}
      />
    </div>
  );
};

const DottedWaveform: React.FC<{
  phase: VoiceCallPhase;
  activity: VoiceCallActivity;
  level: number;
  muted: boolean;
  dotCount?: number;
}> = ({ phase, activity, level, muted, dotCount = 14 }) => {
  const dotColor =
    phase === 'failed'
      ? 'bg-[var(--rok-danger)]'
      : phase === 'reconnecting'
        ? 'bg-amber-500'
        : muted && activity !== 'agent-speaking'
          ? 'bg-[var(--rok-text-muted)]/45'
          : activity === 'agent-speaking'
            ? 'bg-[var(--rok-blue-accent)]'
            : activity === 'caller-speaking'
              ? 'bg-[var(--rok-success)]'
              : activity === 'agent-thinking'
                ? 'bg-[var(--rok-blue-accent)]/75'
                : phase === 'live'
                  ? 'bg-[var(--rok-blue-accent)]/55'
                  : 'bg-[var(--rok-text-muted)]/50';

  const center = (dotCount - 1) / 2;

  return (
    <div
      data-testid="voice-call-level-bar"
      data-activity={activity}
      data-muted={muted ? 'true' : 'false'}
      className="flex items-center gap-[3.5px] h-3.5"
      aria-label="Voice activity waveform"
    >
      {Array.from({ length: dotCount }).map((_, idx) => {
        const dist = Math.abs(idx - center) / Math.max(1, center);
        const envelope = Math.max(0.28, 1 - dist * 0.65);
        let heightPx = 3.5;
        if (phase === 'failed' || (muted && activity !== 'agent-speaking')) {
          heightPx = 3.5;
        } else if (activity === 'agent-speaking') {
          heightPx = 3.5 + 8.5 * Math.max(0.18, level) * envelope;
        } else if (activity === 'caller-speaking') {
          heightPx = 3.5 + 8.0 * Math.max(0.2, level) * envelope;
        } else if (activity === 'agent-thinking') {
          heightPx = 3.5 + 4.0 * envelope;
        } else if (phase === 'connecting' || phase === 'reconnecting') {
          heightPx = 3.2 + 2.4 * envelope;
        } else {
          heightPx = 3.2 + 2.2 * Math.min(1, level * 1.4) * envelope;
        }
        return (
          <span
            key={idx}
            className={`w-[3.5px] rounded-full transition-[height] duration-75 ${dotColor} ${
              activity === 'agent-thinking' || phase === 'connecting' ? 'animate-pulse' : ''
            }`}
            style={{
              height: `${heightPx.toFixed(1)}px`,
              ...(activity === 'agent-thinking' ? { animationDelay: `${(idx % 5) * 90}ms` } : {}),
            }}
          />
        );
      })}
    </div>
  );
};

/**
 * Green pulsing duration pill (`mm:ss`) shown when an active voice call continues
 * while the user navigates to another bot or back to the mobile list view.
 */
export const HiddenCallButton: React.FC<{ className?: string }> = ({ className = '' }) => {
  const voiceCallAgentId = useUiStore((s) => s.voiceCallAgentId);
  const voiceCallElapsedSec = useUiStore((s) => s.voiceCallElapsedSec);
  const voiceCallPhase = useUiStore((s) => s.voiceCallPhase);
  const setVoiceCallMeta = useUiStore((s) => s.setVoiceCallMeta);
  const setMobileView = useUiStore((s) => s.setMobileView);
  const agents = useRosterStore((s) => s.agents);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const lang = useSessionStore((s) => s.lang);
  const langRef = useRef(lang);
  langRef.current = lang;

  if (!voiceCallAgentId) return null;
  const callAgent = agents.find((a) => a.id === voiceCallAgentId);
  const label = callAgent?.name ?? bi('语音通话', 'Voice call', lang);
  const callAgentStyle = (callAgent as { avatarStyle?: string } | undefined)?.avatarStyle;

  return (
    <button
      type="button"
      data-testid="hidden-call-button"
      onClick={() => {
        selectAgent(voiceCallAgentId);
        setMobileView('chat');
        setVoiceCallMeta({ voiceCallMinimized: false });
        window.dispatchEvent(
          new CustomEvent('rokbot:voice-call-expand', { detail: { agentId: voiceCallAgentId } }),
        );
      }}
      title={bi(`返回与 ${label} 的语音通话`, `Return to voice call with ${label}`, lang)}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      className={`rok-titlebar-no-drag pointer-events-auto h-8 pl-2 pr-3 rounded-full bg-[#10B981] hover:bg-[#059669] text-white shadow-[0_6px_18px_rgba(16,185,129,0.35)] inline-flex items-center gap-1.5 text-[12px] font-semibold transition cursor-pointer shrink-0 ${className}`}
    >
      <span
        data-testid="hidden-call-pulse-dot"
        className={`w-2 h-2 rounded-full bg-white ${
          voiceCallPhase === 'failed' ? 'opacity-60' : 'animate-pulse'
        }`}
      />
      <RokBotLivingAvatar
        id={callAgent?.id ?? voiceCallAgentId}
        name={label}
        avatarShape={callAgent?.avatarShape}
        avatarColor={callAgent?.avatarColor}
        avatarStyle={callAgentStyle}
        avatarUrl={callAgent?.avatarUrl ?? undefined}
        avatarDataUrl={callAgent?.avatarDataUrl ?? undefined}
        avatarVersion={(callAgent as { avatarVersion?: string | number | null } | undefined)?.avatarVersion}
        size={18}
      />
      <span className="truncate max-w-[96px]">{label}</span>
      <span data-testid="hidden-call-duration" className="font-mono tabular-nums">
        {formatCallDuration(voiceCallElapsedSec)}
      </span>
    </button>
  );
};

/**
 * Post-call feedback sheet allowing quick thumbs rating and optional comment submission.
 */
export const VoiceCallFeedbackSheet: React.FC = () => null;

export const VoiceCallOverlay: React.FC<{ hiddenByNav?: boolean }> = ({ hiddenByNav = false }) => {
  const agentId = useUiStore((s) => s.voiceCallAgentId);
  const setVoiceCallAgentId = useUiStore((s) => s.setVoiceCallAgentId);
  const setVoiceCallMeta = useUiStore((s) => s.setVoiceCallMeta);
  const setVoiceCallFeedback = useUiStore((s) => s.setVoiceCallFeedback);
  const minimized = useUiStore((s) => s.voiceCallMinimized);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const langRef = useRef(lang);
  langRef.current = lang;
  const hostId = useSessionStore((s) => s.hostId);
  const modelSummary = useSessionStore((s) => s.modelSummary);
  const switchBotVoiceModelRoute = useSessionStore((s) => s.switchBotVoiceModelRoute);
  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const upsertAgent = useRosterStore((s) => s.upsertAgent);

  const [phase, setPhase] = useState<Exclude<VoiceCallPhase, 'idle'>>('connecting');
  const [activity, setActivity] = useState<VoiceCallActivity>('quiet');
  const reconnectAttemptRef = useRef(0);
  const retryConnectRef = useRef<(() => void) | null>(null);
  const isMountedRef = useRef(true);
  const screenVisionSetupSeqRef = useRef(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0.14);
  const [muted, setMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [micStatus, setMicStatus] = useState<'idle' | 'active' | 'denied' | 'unavailable'>('idle');
  const [micFault, setMicFault] = useState<MicFaultKind | null>(null);
  const [screenVisionEnabled, setScreenVisionEnabled] = useState(false);
  const [cancellingTask, setCancellingTask] = useState(false);
  const screenVisionEnabledRef = useRef(false);
  screenVisionEnabledRef.current = screenVisionEnabled;
  const webScreenStreamRef = useRef<MediaStream | null>(null);
  const webScreenVideoRef = useRef<HTMLVideoElement | null>(null);
  const webScreenLastCaptureMsRef = useRef(0);
  const webScreenLastFpRef = useRef<{ len: number; samples: string } | null>(null);
  const pushLiveScreenFrameRef = useRef<(force?: boolean, requestId?: string) => Promise<boolean>>(
    async () => false,
  );
  const cleanupWebScreenVision = useCallback(() => {
    screenVisionSetupSeqRef.current += 1;
    webScreenLastFpRef.current = null;
    if (webScreenStreamRef.current) {
      webScreenStreamRef.current.getTracks().forEach((t) => t.stop());
      webScreenStreamRef.current = null;
    }
    const video = webScreenVideoRef.current;
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
        video.remove();
      } catch {
        // ignore DOM cleanup errors
      }
      webScreenVideoRef.current = null;
    }
  }, []);
  const micMonitorRef = useRef<MicActivityMonitor | null>(null);
  const activeAgentForRun = agentId ? agents.find((a) => a.id === agentId) : undefined;
  const isAgentRunning = Boolean(
    activeAgentForRun &&
      (activeAgentForRun.status === 'running' || (activeAgentForRun as { isRunning?: boolean }).isRunning),
  );
  const [transcriptLines, setTranscriptLines] = useState<VoiceTranscriptLine[]>([]);
  const [streamingBotLine, setStreamingBotLine] = useState('');
  const [liveInput, setLiveInput] = useState('');
  const [voices, setVoices] = useState<Array<{ id: string; name: string; language?: string }>>([]);
  const [selectedVoice, setSelectedVoice] = useState('');
  const [selectedLanguage, setSelectedLanguage] = useState('auto');
  const [speed, setSpeed] = useState(1.0);
  const [vadPacing, setVadPacing] = useState<VoiceVadPacing>('normal');
  const [micPref, setMicPref] = useState<MicPreferences>(() => readMicPreferences());
  const [micDevices, setMicDevices] = useState<AudioInputDeviceOption[]>([]);
  const [prefFeedback, setPrefFeedback] = useState<'none' | 'applied' | 'saved'>('none');
  const [gearOpen, setGearOpen] = useState(false);
  const [captionsOpen, setCaptionsOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const handleTransferCall = async (toAgentId: string) => {
    if (!agentId || !toAgentId || transferring) return;
    setTransferring(true);
    try {
      const res = await api.transferVoiceCall({
        callId: callIdRef.current || `vcall-${Date.now()}`,
        fromAgentId: agentId,
        toAgentId,
      });
      setTransferOpen(false);
      setVoiceCallAgentId(res.toAgentId || toAgentId);
      setPhase('live');
      pushToast(
        res.handoffGreeting || bi('已转接至目标 Bot', 'Call transferred', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Transfer failed', 'danger');
    } finally {
      setTransferring(false);
    }
  };

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const speakerAnalyserRef = useRef<AnalyserNode | null>(null);
  const micWorkletRef = useRef<AudioWorkletNode | null>(null);
  const micScriptProcRef = useRef<ScriptProcessorNode | null>(null);
  const micSilentGainRef = useRef<GainNode | null>(null);
  const vadRef = useRef<ClientSilenceVad | null>(null);
  const micAgcRef = useRef<SoftwareMicAgc | null>(null);
  const micPrefRef = useRef<MicPreferences>(micPref);
  const micSetupSeqRef = useRef(0);
  const vadPacingRef = useRef<VoiceVadPacing>('normal');
  const rafRef = useRef<number | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeAudioUrlRef = useRef<string | null>(null);
  const activeMediaSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const activePcmSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPcmPlayTimeRef = useRef<number>(0);
  const activeOutputItemIdRef = useRef<string | null>(null);
  const activeOutputStartMsRef = useRef<number>(0);
  const receivedMp3RespRef = useRef<string | null>(null);
  const receivedAudioRespRef = useRef<string | null>(null);
  const responseDoneForRespIdRef = useRef<string | null>(null);
  const playbackDoneSentForRespRef = useRef<string | null>(null);
  const playbackGenRef = useRef(0);
  const mp3DecodeChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingMp3DecodesRef = useRef(0);
  const currentRespTextRef = useRef<string>('');
  const activeRespIdRef = useRef<string | null>(null);
  const cancelledRespIdsRef = useRef<Set<string>>(new Set());
  const cancelledItemIdsRef = useRef<Set<string>>(new Set());
  const awaitingNewResponseAfterBargeInRef = useRef(false);
  const lastCommittedRespRef = useRef<{ id: string; text: string } | null>(null);
  const userEndedRef = useRef(false);
  const mutedRef = useRef(muted);
  const speakerMutedRef = useRef(speakerMuted);
  const selectedVoiceRef = useRef(selectedVoice);
  const activityRef = useRef<VoiceCallActivity>(activity);
  const callIdRef = useRef<string>('');
  const callStartedAtMsRef = useRef<number>(0);
  const wasLiveRef = useRef<boolean>(false);
  const startMicRef = useRef<(() => Promise<void>) | null>(null);
  const transcriptScrollRef = useRef<HTMLDivElement>(null);
  const mp3QueueRef = useRef<Array<{ b64: string; mimeType: string; itemId?: string }>>([]);
  const transcriptLinesRef = useRef<VoiceTranscriptLine[]>(transcriptLines);
  transcriptLinesRef.current = transcriptLines;
  const elapsedSecRef = useRef(elapsedSec);
  elapsedSecRef.current = elapsedSec;
  const agentNameRef = useRef('');
  const remoteHangupRef = useRef<{
    ending: string;
    reason?: string;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const fallbackTtsPendingRef = useRef(false);
  const finalizeRemoteHangupRef = useRef<
    (opts: { ending?: string; reason?: string; showToast?: boolean }) => void
  >(() => {});

  const clearRemoteHangup = useCallback(() => {
    if (remoteHangupRef.current?.timer) {
      clearTimeout(remoteHangupRef.current.timer);
    }
    remoteHangupRef.current = null;
    fallbackTtsPendingRef.current = false;
  }, []);

  const setMinimized = useCallback(
    (next: boolean) => {
      setVoiceCallMeta({ voiceCallMinimized: next });
    },
    [setVoiceCallMeta],
  );

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    activityRef.current = activity;
  }, [activity]);

  useEffect(() => {
    micPrefRef.current = micPref;
  }, [micPref]);

  const refreshMicDevices = useCallback(async () => {
    const list = await listAudioInputDevices();
    setMicDevices(list);
  }, []);

  useEffect(() => {
    const unsub = subscribeMicPreferences((next) => {
      micPrefRef.current = next;
      setMicPref(next);
      const th = getVadThresholdsForSensitivity(next.sensitivity);
      micAgcRef.current?.updateConfig({
        enabled: next.autoBoost,
        manualGain: next.inputGain,
        targetRms: th.agcTargetRms,
        maxGain: th.agcMaxGain,
      });
      vadRef.current?.updateConfig({
        speechThreshold: th.clientSpeechThreshold,
        silenceThreshold: th.clientSilenceThreshold,
      });
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!agentId) return;
    if (gearOpen || phase === 'live') {
      void refreshMicDevices();
    }
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md || typeof md.addEventListener !== 'function') return;
    const onChange = () => {
      void refreshMicDevices();
    };
    md.addEventListener('devicechange', onChange);
    return () => {
      if (typeof md.removeEventListener === 'function') {
        md.removeEventListener('devicechange', onChange);
      }
    };
  }, [agentId, gearOpen, phase, refreshMicDevices]);

  const stopActiveAudio = useCallback(() => {
    playbackGenRef.current += 1;
    pendingMp3DecodesRef.current = 0;
    mp3DecodeChainRef.current = Promise.resolve();
    mp3QueueRef.current = [];
    if (activeAudioRef.current) {
      try {
        activeAudioRef.current.onended = null;
        activeAudioRef.current.onerror = null;
        activeAudioRef.current.pause();
        activeAudioRef.current.src = '';
      } catch {
        // ignore
      }
      activeAudioRef.current = null;
    }
    if (activeMediaSourceRef.current) {
      try {
        activeMediaSourceRef.current.disconnect();
      } catch {
        // ignore
      }
      activeMediaSourceRef.current = null;
    }
    if (activePcmSourcesRef.current.size > 0) {
      for (const srcNode of activePcmSourcesRef.current) {
        try {
          srcNode.onended = null;
          srcNode.stop();
          srcNode.disconnect();
        } catch {
          // ignore
        }
      }
      activePcmSourcesRef.current.clear();
    }
    nextPcmPlayTimeRef.current = 0;
    if (activeAudioUrlRef.current) {
      try {
        URL.revokeObjectURL(activeAudioUrlRef.current);
      } catch {
        // ignore
      }
      activeAudioUrlRef.current = null;
    }
    activeOutputStartMsRef.current = 0;
    setActivity((prev) => (prev === 'agent-speaking' ? 'quiet' : prev));
  }, []);

  useEffect(() => {
    speakerMutedRef.current = speakerMuted;
    if (speakerMuted) {
      stopActiveAudio();
    }
  }, [speakerMuted, stopActiveAudio]);

  useEffect(() => {
    selectedVoiceRef.current = selectedVoice;
  }, [selectedVoice]);

  useEffect(() => {
    if (agentId) {
      setVoiceCallMeta({ voiceCallPhase: phase });
    }
  }, [agentId, phase, setVoiceCallMeta]);

  useEffect(() => {
    if (agentId) {
      setVoiceCallMeta({ voiceCallElapsedSec: elapsedSec });
    }
  }, [agentId, elapsedSec, setVoiceCallMeta]);

  useEffect(() => {
    const onExpand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentId?: string }>).detail;
      if (!detail?.agentId || detail.agentId === agentId) {
        setMinimized(false);
      }
    };
    window.addEventListener('rokbot:voice-call-expand', onExpand);
    return () => window.removeEventListener('rokbot:voice-call-expand', onExpand);
  }, [agentId, setMinimized]);

  useEffect(() => {
    const shouldScroll = (!minimized && (transcriptLines.length > 0 || Boolean(streamingBotLine))) || captionsOpen;
    if (!shouldScroll) return;
    const el = transcriptScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [minimized, captionsOpen, transcriptLines, streamingBotLine]);

  const commitPendingBotLine = useCallback((explicitId?: string, explicitText?: string): string => {
    const text = (explicitText ?? currentRespTextRef.current).trim();
    const id = explicitId || activeRespIdRef.current || `bot-${Date.now()}`;
    currentRespTextRef.current = '';
    activeRespIdRef.current = null;
    setStreamingBotLine('');
    if (text) {
      lastCommittedRespRef.current = { id, text };
      setTranscriptLines((prev) =>
        appendVoiceTranscriptLine(prev, {
          id,
          role: 'assistant',
          text,
          timestampMs: Date.now(),
        }),
      );
    }
    return text;
  }, []);

  const recordCancelledIds = useCallback((respId?: string | null, itemId?: string | null) => {
    const cleanResp = respId?.trim();
    if (cleanResp) {
      cancelledRespIdsRef.current.add(cleanResp);
      if (cancelledRespIdsRef.current.size > 32) {
        const oldest = cancelledRespIdsRef.current.values().next().value;
        if (oldest) cancelledRespIdsRef.current.delete(oldest);
      }
    }
    const cleanItem = itemId?.trim();
    if (cleanItem) {
      cancelledItemIdsRef.current.add(cleanItem);
      if (cancelledItemIdsRef.current.size > 32) {
        const oldest = cancelledItemIdsRef.current.values().next().value;
        if (oldest) cancelledItemIdsRef.current.delete(oldest);
      }
    }
  }, []);

  /**
   * Captures the currently playing assistant item ID and played `audio_end_ms` BEFORE
   * stopping playback, commits any streamed reply text so it never vanishes on barge-in,
   * then emits `response.cancel` + `conversation.item.truncate`.
   */
  const triggerBargeIn = useCallback(() => {
    const respId = activeRespIdRef.current;
    const doneRespId = responseDoneForRespIdRef.current;
    const itemId = activeOutputItemIdRef.current;
    const hasPendingText = currentRespTextRef.current.trim().length > 0;
    const hasPlayingOutput =
      Boolean(activeAudioRef.current) ||
      activePcmSourcesRef.current.size > 0 ||
      pendingMp3DecodesRef.current > 0 ||
      Boolean(itemId) ||
      activityRef.current === 'agent-speaking' ||
      (Boolean(respId) && activityRef.current === 'agent-thinking');

    if (hasPendingText) {
      commitPendingBotLine();
    }

    if (!hasPlayingOutput) return;

    recordCancelledIds(respId, itemId);
    recordCancelledIds(doneRespId, null);
    awaitingNewResponseAfterBargeInRef.current = true;
    responseDoneForRespIdRef.current = null;

    const audioEl = activeAudioRef.current;
    let playedMs = 0;
    if (audioEl && Number.isFinite(audioEl.currentTime) && audioEl.currentTime > 0) {
      playedMs = Math.round(audioEl.currentTime * 1000);
    } else if (activeOutputStartMsRef.current > 0) {
      playedMs = Math.max(0, Date.now() - activeOutputStartMsRef.current);
    }

    stopActiveAudio();
    activeOutputItemIdRef.current = null;

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'response.cancel' }));
        if (itemId) {
          ws.send(
            JSON.stringify({
              type: 'conversation.item.truncate',
              item_id: itemId,
              content_index: 0,
              audio_end_ms: playedMs,
            }),
          );
        }
      } catch {
        // ignore send errors
      }
    }
  }, [commitPendingBotLine, recordCancelledIds, stopActiveAudio]);

  const ensureAudioContext = useCallback((): AudioContext | null => {
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      if (
        audioCtxRef.current.state === 'suspended' &&
        typeof audioCtxRef.current.resume === 'function'
      ) {
        void audioCtxRef.current.resume().catch(() => undefined);
      }
      return audioCtxRef.current;
    }
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        void ctx.resume().catch(() => undefined);
      }
      return ctx;
    } catch {
      return null;
    }
  }, []);

  const ensureSpeakerAnalyser = useCallback(
    (ctx: AudioContext): AnalyserNode | null => {
      if (speakerAnalyserRef.current) return speakerAnalyserRef.current;
      if (typeof ctx.createAnalyser !== 'function') return null;
      try {
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.connect(ctx.destination);
        speakerAnalyserRef.current = analyser;
        return analyser;
      } catch {
        return null;
      }
    },
    [],
  );

  const finalizeRemoteHangup = useCallback(
    (opts: { ending?: string; reason?: string; showToast?: boolean }) => {
      if (userEndedRef.current) return;
      userEndedRef.current = true;
      const ending = opts.ending || 'agent-ended';
      clearRemoteHangup();
      commitPendingBotLine();
      cleanupWebScreenVision();
      void getDesktopBridge()?.callBar?.hide().catch(() => undefined);
      void getDesktopBridge()?.voice?.resetVisionSession(callIdRef.current || undefined);
      setPhase('ending');
      setMinimized(false);
      stopActiveAudio();
      playVoiceChime('disconnect');

      const endedAtMs = Date.now();
      const callId = callIdRef.current || `vcall-${endedAtMs}`;
      const startedAtMs = callStartedAtMsRef.current || endedAtMs;
      const currentElapsedSec = elapsedSecRef.current;
      const currentLines = transcriptLinesRef.current;
      const durationMs = Math.max(currentElapsedSec * 1000, endedAtMs - startedAtMs);

      if (agentId && (wasLiveRef.current || currentElapsedSec > 0 || currentLines.length > 0)) {
        useChatStore.getState().upsertOptimisticVoiceReceipt(agentId, {
          callId,
          startedAtMs,
          endedAtMs,
          durationMs,
          ending,
          turns: currentLines.map((l) => ({
            id: l.id,
            speaker: l.role,
            text: l.text,
            timestampMs: l.timestampMs ?? endedAtMs,
          })),
        });
      }

      if (ending === 'agent-ended' && opts.showToast !== false) {
        const displayName =
          agentNameRef.current ||
          useRosterStore.getState().agents.find((a) => a.id === agentId)?.name ||
          'Bot';
        pushToast(
          bi(`${displayName} 已挂断通话`, `${displayName} ended the call`, langRef.current),
          'info',
        );
      }

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1000, ending === 'agent-ended' ? 'Ended by assistant' : 'Remote closed');
        } catch {
          // ignore
        }
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      if (agentId) {
        void useChatStore.getState().refreshTail(agentId);
      }
      setVoiceCallAgentId(null);
    },
    [
      agentId,
      cleanupWebScreenVision,
      clearRemoteHangup,
      commitPendingBotLine,
      pushToast,
      setMinimized,
      setVoiceCallAgentId,
      stopActiveAudio,
    ],
  );
  finalizeRemoteHangupRef.current = finalizeRemoteHangup;

  const sendPlaybackDoneIfIdle = useCallback(() => {
    if (
      activePcmSourcesRef.current.size > 0 ||
      activeAudioRef.current ||
      pendingMp3DecodesRef.current > 0 ||
      mp3QueueRef.current.length > 0
    ) {
      return;
    }
    const doneRespId = responseDoneForRespIdRef.current;
    if (
      doneRespId &&
      playbackDoneSentForRespRef.current !== doneRespId &&
      (activeOutputItemIdRef.current || receivedAudioRespRef.current || receivedMp3RespRef.current)
    ) {
      playbackDoneSentForRespRef.current = doneRespId;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: 'response.playback.done',
              ...(activeOutputItemIdRef.current ? { item_id: activeOutputItemIdRef.current } : {}),
            }),
          );
        } catch {
          // ignore send errors
        }
      }
    }
    activeOutputItemIdRef.current = null;
    activeOutputStartMsRef.current = 0;
    setActivity((prev) => (prev === 'agent-speaking' ? 'quiet' : prev));
    if (remoteHangupRef.current && !fallbackTtsPendingRef.current) {
      const pending = remoteHangupRef.current;
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = setTimeout(() => {
        finalizeRemoteHangupRef.current({
          ending: pending.ending,
          reason: pending.reason,
          showToast: true,
        });
      }, 350);
    }
  }, []);

  const scheduleDecodedAudioBuffer = useCallback(
    (ctx: AudioContext, buffer: AudioBuffer, itemId?: string) => {
      if (itemId && !activeOutputItemIdRef.current) {
        activeOutputItemIdRef.current = itemId;
      }
      if (activeOutputStartMsRef.current === 0) {
        activeOutputStartMsRef.current = Date.now();
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const analyser = ensureSpeakerAnalyser(ctx);
      src.connect(analyser ?? ctx.destination);
      const now = ctx.currentTime || 0;
      const startAt =
        nextPcmPlayTimeRef.current > now ? nextPcmPlayTimeRef.current : now + 0.03;
      nextPcmPlayTimeRef.current = startAt + buffer.duration;
      activePcmSourcesRef.current.add(src);
      setActivity('agent-speaking');
      src.onended = () => {
        activePcmSourcesRef.current.delete(src);
        sendPlaybackDoneIfIdle();
      };
      src.start(startAt);
    },
    [ensureSpeakerAnalyser, sendPlaybackDoneIfIdle],
  );

  const playAudioViaHtmlElement = useCallback(
    async (b64: string, mimeType: string, itemId?: string) => {
      if (!b64 || speakerMutedRef.current || userEndedRef.current) return;
      if (activeAudioRef.current) {
        mp3QueueRef.current.push({ b64, mimeType, itemId });
        return;
      }

      const startNext = async (chunk: { b64: string; mimeType: string; itemId?: string }) => {
        if (!chunk.b64 || speakerMutedRef.current || userEndedRef.current) {
          mp3QueueRef.current = [];
          return;
        }
        if (chunk.itemId) activeOutputItemIdRef.current = chunk.itemId;
        activeOutputStartMsRef.current = Date.now();
        const { url, revoke } = base64ToAudioUrl(chunk.b64, chunk.mimeType);
        const audio = new Audio(url);
        activeAudioRef.current = audio;
        activeAudioUrlRef.current = revoke ? url : null;

        const ctx = ensureAudioContext();
        if (ctx && typeof ctx.createMediaElementSource === 'function') {
          try {
            const speakerAnalyser = ensureSpeakerAnalyser(ctx);
            if (speakerAnalyser) {
              const mediaSrc = ctx.createMediaElementSource(audio);
              mediaSrc.connect(speakerAnalyser);
              activeMediaSourceRef.current = mediaSrc;
            }
          } catch {
            // Graceful fallback if createMediaElementSource is unsupported
          }
        }

        const finishChunk = () => {
          if (activeAudioRef.current !== audio) return;
          activeAudioRef.current = null;
          if (activeMediaSourceRef.current) {
            try { activeMediaSourceRef.current.disconnect(); } catch { /* ignore */ }
            activeMediaSourceRef.current = null;
          }
          if (activeAudioUrlRef.current) {
            try { URL.revokeObjectURL(activeAudioUrlRef.current); } catch { /* ignore */ }
            activeAudioUrlRef.current = null;
          }
          const next = mp3QueueRef.current.shift();
          if (next && !speakerMutedRef.current && !userEndedRef.current) {
            void startNext(next);
          } else {
            sendPlaybackDoneIfIdle();
          }
        };

        setActivity('agent-speaking');
        audio.onended = finishChunk;
        audio.onerror = finishChunk;
        try {
          await audio.play();
        } catch {
          finishChunk();
        }
      };

      await startNext({ b64, mimeType, itemId });
    },
    [ensureAudioContext, ensureSpeakerAnalyser, sendPlaybackDoneIfIdle],
  );

  const playAudioPayload = useCallback(
    async (b64: string, mimeType: string, itemId?: string) => {
      if (!b64 || speakerMutedRef.current || userEndedRef.current) return;
      const ctx = ensureAudioContext();
      const canDecodeToWebAudio = Boolean(
        ctx &&
          typeof ctx.decodeAudioData === 'function' &&
          typeof ctx.createBufferSource === 'function',
      );
      if (canDecodeToWebAudio && ctx && !activeAudioRef.current) {
        const gen = playbackGenRef.current;
        pendingMp3DecodesRef.current += 1;
        setActivity('agent-speaking');
        const nextTask = mp3DecodeChainRef.current.then(async () => {
          try {
            if (playbackGenRef.current !== gen || speakerMutedRef.current || userEndedRef.current) {
              return;
            }
            const ab = base64ToArrayBuffer(b64);
            const audioBuf = await ctx.decodeAudioData(ab.slice(0));
            if (playbackGenRef.current !== gen || speakerMutedRef.current || userEndedRef.current) {
              return;
            }
            scheduleDecodedAudioBuffer(ctx, audioBuf, itemId);
          } catch {
            if (playbackGenRef.current === gen && !speakerMutedRef.current && !userEndedRef.current) {
              await playAudioViaHtmlElement(b64, mimeType, itemId);
            }
          } finally {
            if (playbackGenRef.current === gen) {
              pendingMp3DecodesRef.current = Math.max(0, pendingMp3DecodesRef.current - 1);
              sendPlaybackDoneIfIdle();
            }
          }
        });
        mp3DecodeChainRef.current = nextTask;
        await nextTask;
        return;
      }

      await playAudioViaHtmlElement(b64, mimeType, itemId);
    },
    [ensureAudioContext, playAudioViaHtmlElement, scheduleDecodedAudioBuffer, sendPlaybackDoneIfIdle],
  );

  const playPcm16DeltaChunk = useCallback(
    (b64Delta: string, itemId?: string) => {
      if (!b64Delta || speakerMutedRef.current || userEndedRef.current) return;
      const ctx = ensureAudioContext();
      if (!ctx || typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') {
        return;
      }
      try {
        const samples = pcm16Base64ToFloat32(b64Delta);
        if (samples.length === 0) return;
        const buffer = ctx.createBuffer(1, samples.length, VOICE_PCM_SAMPLE_RATE);
        buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
        scheduleDecodedAudioBuffer(ctx, buffer, itemId);
      } catch {
        // ignore malformed PCM delta
      }
    },
    [ensureAudioContext, scheduleDecodedAudioBuffer],
  );

  const agent = agents.find((a) => a.id === agentId);
  agentNameRef.current = agent?.name ?? '';

  const voicePills = useMemo<VoiceOptionPill[]>(() => {
    const autoPill: VoiceOptionPill = {
      id: '',
      label: bi('自动 (按 Bot 匹配)', 'Auto (match Bot)', lang),
    };
    const byId = new Map<string, VoiceOptionPill>();
    for (const v of voices) {
      if (!v.id || byId.has(v.id)) continue;
      byId.set(v.id, { id: v.id, label: v.name || v.id, language: v.language });
    }
    for (const v of CURATED_TTS_VOICES) {
      if (!byId.has(v.id)) {
        byId.set(v.id, { id: v.id, label: v.name, language: v.language });
      }
    }
    const list = Array.from(byId.values());
    if (selectedLanguage.startsWith('zh')) {
      list.sort(
        (a, b) =>
          Number(b.language?.startsWith('zh') ?? false) - Number(a.language?.startsWith('zh') ?? false),
      );
    } else if (selectedLanguage.startsWith('en')) {
      list.sort(
        (a, b) =>
          Number(b.language?.startsWith('en') ?? false) - Number(a.language?.startsWith('en') ?? false),
      );
    }
    return [autoPill, ...list];
  }, [voices, lang, selectedLanguage]);

  // Call duration timer while live
  useEffect(() => {
    if (!agentId || phase !== 'live') return;
    const timer = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [agentId, phase]);

  // Baseline audio level when muted or not live (zero Math.random())
  useEffect(() => {
    if (!agentId || phase !== 'live') {
      setAudioLevel(0.14);
      return;
    }
    if (muted && activity !== 'agent-speaking') {
      setAudioLevel(0.04);
    }
  }, [agentId, phase, muted, activity]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!agentId) {
      reconnectAttemptRef.current = 0;
      retryConnectRef.current = null;
      setPhase('connecting');
      setActivity('quiet');
      setElapsedSec(0);
      setTranscriptLines([]);
      setStreamingBotLine('');
      setLiveInput('');
      setGearOpen(false);
      setCaptionsOpen(false);
      setTransferOpen(false);
      return;
    }
    let cancelled = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDwellTimer = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer);
        dwellTimer = null;
      }
    };
    userEndedRef.current = false;
    reconnectAttemptRef.current = 0;
    cancelledRespIdsRef.current.clear();
    cancelledItemIdsRef.current.clear();
    awaitingNewResponseAfterBargeInRef.current = false;
    setPhase('connecting');
    setActivity('quiet');
    setElapsedSec(0);
    setTranscriptLines([]);
    setStreamingBotLine('');
    setLiveInput('');
    setGearOpen(false);
    setCaptionsOpen(false);
    setTransferOpen(false);
    setMicStatus('idle');
    setPrefFeedback('none');
    setVoiceError(null);
    callIdRef.current = `vcall-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    callStartedAtMsRef.current = Date.now();
    wasLiveRef.current = false;

    const liveAgent = useRosterStore.getState().agents.find((a) => a.id === agentId);
    const agentVoice = (
      liveAgent as { voice?: { id?: string; voiceId?: string; speed?: number; language?: string } } | undefined
    )?.voice;
    const stored = readStoredVoicePref(hostId, agentId);
    const initialVoice = agentVoice?.voiceId ?? agentVoice?.id ?? stored?.voiceId ?? '';
    const initialSpeed = clampVoiceSpeed(agentVoice?.speed ?? stored?.speed ?? 1.0);
    const initialLang = agentVoice?.language ?? stored?.language ?? 'auto';
    const initialPacing = resolveVoiceVadPacing(stored?.vadPacing);
    setSelectedVoice(initialVoice);
    setSpeed(initialSpeed);
    setSelectedLanguage(initialLang);
    setVadPacing(initialPacing);
    vadPacingRef.current = initialPacing;

    void api
      .getVoiceOptions()
      .then((res) => {
        if (cancelled) return;
        setVoices(res.voices ?? []);
        if (agentVoice?.speed === undefined && stored === null && res.defaults?.speed !== undefined) {
          setSpeed(clampVoiceSpeed(res.defaults.speed));
        }
      })
      .catch(() => undefined);

    const sessionVoicePref = {
      ...(initialVoice ? { id: initialVoice, voiceId: initialVoice } : {}),
      speed: initialSpeed,
    };

    const cleanupMicNodes = () => {
      if (micWorkletRef.current) {
        try {
          micWorkletRef.current.port.onmessage = null;
          micWorkletRef.current.disconnect();
        } catch {
          // ignore
        }
        micWorkletRef.current = null;
      }
      if (micScriptProcRef.current) {
        try {
          micScriptProcRef.current.onaudioprocess = null;
          micScriptProcRef.current.disconnect();
        } catch {
          // ignore
        }
        micScriptProcRef.current = null;
      }
      if (micSilentGainRef.current) {
        try {
          micSilentGainRef.current.disconnect();
        } catch {
          // ignore
        }
        micSilentGainRef.current = null;
      }
      if (micSourceRef.current) {
        try {
          micSourceRef.current.disconnect();
        } catch {
          // ignore
        }
        micSourceRef.current = null;
      }
      if (micAnalyserRef.current) {
        try {
          micAnalyserRef.current.disconnect();
        } catch {
          // ignore
        }
        micAnalyserRef.current = null;
      }
      vadRef.current?.reset();
      vadRef.current = null;
      micAgcRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };

    const setupMicCapture = async () => {
      if (cancelled || userEndedRef.current) return;
      const mySeq = ++micSetupSeqRef.current;
      prewarmAudioContext();
      if (!navigator.mediaDevices?.getUserMedia) {
        setMicStatus('unavailable');
        setMicFault('mic_unavailable');
        return;
      }

      cleanupMicNodes();
      const monitor = new MicActivityMonitor({
        onFault: (fault) => {
          if (!cancelled && !userEndedRef.current && mySeq === micSetupSeqRef.current) {
            setMicFault(fault);
          }
        },
      });
      monitor.setMuted(mutedRef.current);
      micMonitorRef.current = monitor;
      try {
        const activeMicPref = micPrefRef.current;
        const stream = await acquireMicStream('voice-call', activeMicPref);

        if (cancelled || userEndedRef.current || mySeq !== micSetupSeqRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        stream.getAudioTracks().forEach((t) => {
          t.enabled = !mutedRef.current;
        });
        setMicStatus('active');
        setMicFault(null);
        void listAudioInputDevices().then((list) => {
          if (!cancelled && !userEndedRef.current) setMicDevices(list);
        });

        const ctx = ensureAudioContext();
        if (!ctx) return;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          void ctx.resume().catch(() => undefined);
        }

        const source = ctx.createMediaStreamSource(stream);
        micSourceRef.current = source;
        const micAnalyser = ctx.createAnalyser();
        micAnalyser.fftSize = 256;
        source.connect(micAnalyser);
        micAnalyserRef.current = micAnalyser;

        const thresholds = getVadThresholdsForSensitivity(activeMicPref.sensitivity);
        const agc = new SoftwareMicAgc({
          enabled: activeMicPref.autoBoost,
          manualGain: activeMicPref.inputGain,
          targetRms: thresholds.agcTargetRms,
          maxGain: thresholds.agcMaxGain,
        });
        micAgcRef.current = agc;

        const activePacing = vadPacingRef.current;
        const vad = new ClientSilenceVad({
          speechThreshold: thresholds.clientSpeechThreshold,
          silenceThreshold: thresholds.clientSilenceThreshold,
          enabled: activePacing !== 'manual',
          silenceMs: silenceMsForPacing(activePacing),
          onSpeechStart: () => {
            triggerBargeIn();
            activityRef.current = 'caller-speaking';
            setActivity('caller-speaking');
          },
          onSilenceCommit: () => {
            if (screenVisionEnabledRef.current) {
              void pushLiveScreenFrameRef.current(true);
            }
            const ws = wsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
              } catch {
                // ignore
              }
            }
            setActivity((prev) => (prev === 'caller-speaking' ? 'agent-thinking' : prev));
          },
        });
        vadRef.current = vad;

        // Accumulate resampled 24kHz chunks to >= 480 samples (20ms) per WS frame
        let pendingPcm = new Float32Array(0);
        const flushPcmFrame = (samples24k: Float32Array) => {
          const ws = wsRef.current;
          if (!ws || ws.readyState !== WebSocket.OPEN || mutedRef.current || cancelled) return;
          const b64 = float32ToPcm16Base64(samples24k);
          try {
            ws.send(
              JSON.stringify({
                type: 'input_audio_buffer.append',
                audio: b64,
              }),
            );
          } catch {
            // ignore
          }
        };

        const handleMicChunk = (rawChunk: Float32Array, sampleRate: number) => {
          if (
            cancelled ||
            userEndedRef.current ||
            remoteHangupRef.current ||
            mutedRef.current ||
            mySeq !== micSetupSeqRef.current
          ) {
            return;
          }
          micMonitorRef.current?.recordPcm(rawChunk);
          const resampled = resampleFloat32To24kHz(rawChunk, sampleRate, VOICE_PCM_SAMPLE_RATE);
          const processed = agc.process(resampled, {
            freezeAdaptation: activityRef.current === 'agent-speaking',
          });
          const rms = computePcmRms(processed);
          vad.processFrame(rms, Date.now());

          const merged = new Float32Array(pendingPcm.length + processed.length);
          merged.set(pendingPcm, 0);
          merged.set(processed, pendingPcm.length);
          if (merged.length >= 480) {
            flushPcmFrame(merged);
            pendingPcm = new Float32Array(0);
          } else {
            pendingPcm = merged;
          }
        };

        let workletAttached = false;
        const workletLoaded = await ensureVoiceWorkletModule(ctx);
        if (workletLoaded && !cancelled && !userEndedRef.current && mySeq === micSetupSeqRef.current) {
          try {
            const workletNode = new AudioWorkletNode(ctx, 'rokbot-pcm-processor');
            workletNode.port.onmessage = (ev: MessageEvent) => {
              if (ev.data instanceof Float32Array) {
                handleMicChunk(ev.data, ctx.sampleRate || VOICE_PCM_SAMPLE_RATE);
              }
            };
            const silentGain = ctx.createGain();
            silentGain.gain.value = 0;
            source.connect(workletNode);
            workletNode.connect(silentGain);
            silentGain.connect(ctx.destination);
            micWorkletRef.current = workletNode;
            micSilentGainRef.current = silentGain;
            workletAttached = true;
          } catch {
            workletAttached = false;
          }
        }

        if (
          !workletAttached &&
          !cancelled &&
          !userEndedRef.current &&
          mySeq === micSetupSeqRef.current &&
          typeof ctx.createScriptProcessor === 'function'
        ) {
          const proc = ctx.createScriptProcessor(2048, 2, 1);
          const silentGain = ctx.createGain();
          silentGain.gain.value = 0;
          proc.onaudioprocess = (ev: AudioProcessingEvent) => {
            const buf = ev.inputBuffer;
            const numCh =
              typeof buf.numberOfChannels === 'number' && buf.numberOfChannels > 0
                ? buf.numberOfChannels
                : 1;
            if (numCh <= 1) {
              handleMicChunk(new Float32Array(buf.getChannelData(0)), ctx.sampleRate || VOICE_PCM_SAMPLE_RATE);
              return;
            }
            const channels: Float32Array[] = [];
            for (let c = 0; c < numCh; c += 1) {
              channels.push(buf.getChannelData(c));
            }
            handleMicChunk(mixInputChannelsToMono(channels), ctx.sampleRate || VOICE_PCM_SAMPLE_RATE);
          };
          source.connect(proc);
          proc.connect(silentGain);
          silentGain.connect(ctx.destination);
          micScriptProcRef.current = proc;
          micSilentGainRef.current = silentGain;
        }
      } catch (err) {
        if (cancelled || mySeq !== micSetupSeqRef.current) return;
        const fault = classifyMicError(err);
        setMicFault(fault);
        if (fault === 'mic_denied') {
          setMicStatus('denied');
        } else {
          setMicStatus('unavailable');
        }
      }
    };

    startMicRef.current = setupMicCapture;

    // Real AnalyserNode RAF metering loop for both speaker and mic graphs
    const startMeteringLoop = () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      let micBuf: Uint8Array | null = null;
      let spkBuf: Uint8Array | null = null;
      const sample = () => {
        if (cancelled || userEndedRef.current) return;
        const spk = speakerAnalyserRef.current;
        const mic = micAnalyserRef.current;
        if (activityRef.current === 'agent-speaking' && spk) {
          if (!spkBuf || spkBuf.length !== spk.frequencyBinCount) {
            spkBuf = new Uint8Array(spk.frequencyBinCount || 128);
          }
          const lvl = measureAnalyserLevel(spk, spkBuf);
          if (lvl !== null) {
            setAudioLevel((prev) => prev * 0.45 + lvl * 0.55);
          }
        } else if (!mutedRef.current && mic) {
          if (!micBuf || micBuf.length !== mic.frequencyBinCount) {
            micBuf = new Uint8Array(mic.frequencyBinCount || 128);
          }
          const lvl = measureAnalyserLevel(mic, micBuf);
          if (lvl !== null) {
            setAudioLevel((prev) => prev * 0.5 + lvl * 0.5);
          }
        }
        rafRef.current = requestAnimationFrame(sample);
      };
      rafRef.current = requestAnimationFrame(sample);
    };

    const cleanupAttemptResources = () => {
      clearDwellTimer();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      stopActiveAudio();
      cleanupMicNodes();
      try {
        speakerAnalyserRef.current?.disconnect();
      } catch {
        // ignore
      }
      speakerAnalyserRef.current = null;
      const existingWs = wsRef.current;
      wsRef.current = null;
      if (existingWs) {
        existingWs.onopen = null;
        existingWs.onmessage = null;
        existingWs.onerror = null;
        existingWs.onclose = null;
        try {
          existingWs.close();
        } catch {
          // ignore
        }
      }
    };

    const scheduleReconnect = (failedToast?: string) => {
      if (cancelled || userEndedRef.current) return;
      cleanupAttemptResources();
      if (reconnectAttemptRef.current < VOICE_MAX_REDIAL_ATTEMPTS) {
        const delayMs = computeRedialDelayMs(reconnectAttemptRef.current);
        reconnectAttemptRef.current += 1;
        setPhase('reconnecting');
        if (connectTimer !== null) clearTimeout(connectTimer);
        connectTimer = setTimeout(() => {
          connectTimer = null;
          startSession();
        }, delayMs);
      } else {
        setPhase('failed');
        if (failedToast) {
          pushToast(failedToast, 'danger');
        }
      }
    };

    const startSession = () => {
      if (cancelled || userEndedRef.current) return;
      const pendingIncomingCallId = useUiStore.getState().pendingIncomingCallId ?? undefined;
      if (pendingIncomingCallId) {
        useUiStore.getState().setPendingIncomingCallId(null);
      }
      void (pendingIncomingCallId
        ? api.createVoiceSession(agentId, 'native-aec-v1', sessionVoicePref, pendingIncomingCallId)
        : api.createVoiceSession(agentId, 'native-aec-v1', sessionVoicePref))
        .then(async (session) => {
          if (cancelled || userEndedRef.current) return;
          if ((session as { callId?: string }).callId) {
            callIdRef.current = String((session as { callId?: string }).callId);
          }
          const protocol = `xai-client-secret.${session.clientSecret}`;
          const resolveWs = getDesktopBridge()?.host?.resolveVoiceWsUrl;
          const wsUrl =
            typeof resolveWs === 'function'
              ? await resolveWs(session.websocketUrl).catch(() => session.websocketUrl)
              : session.websocketUrl;
          if (cancelled || userEndedRef.current) return;
          const ws = new WebSocket(wsUrl, [protocol]);
          wsRef.current = ws;
          let disconnectHandled = false;
          const handleDisconnect = (reason?: string, closeCode?: number) => {
            if (cancelled || userEndedRef.current || disconnectHandled) return;
            disconnectHandled = true;
            clearDwellTimer();
            if (closeCode === 1000) {
              const hasAudioInFlight =
                activePcmSourcesRef.current.size > 0 ||
                Boolean(activeAudioRef.current) ||
                pendingMp3DecodesRef.current > 0 ||
                mp3QueueRef.current.length > 0 ||
                fallbackTtsPendingRef.current;
              if (remoteHangupRef.current && hasAudioInFlight) {
                return;
              }
              if (hasAudioInFlight) {
                const timer = setTimeout(() => {
                  finalizeRemoteHangupRef.current({ ending: 'remote-closed', showToast: false });
                }, 15_000);
                remoteHangupRef.current = { ending: 'remote-closed', timer };
                return;
              }
              finalizeRemoteHangupRef.current({
                ending: remoteHangupRef.current?.ending ?? 'remote-closed',
                reason: remoteHangupRef.current?.reason,
                showToast: Boolean(remoteHangupRef.current),
              });
              return;
            }
            setActivity('quiet');
            if (reason) {
              setVoiceError(reason);
            }
            scheduleReconnect();
          };

          ws.onopen = async () => {
            if (cancelled || userEndedRef.current) {
              ws.close();
              return;
            }
            clearDwellTimer();
            dwellTimer = setTimeout(() => {
              dwellTimer = null;
              if (!cancelled && !userEndedRef.current && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
                reconnectAttemptRef.current = 0;
              }
            }, 5000);
            const isFirstConnect = !wasLiveRef.current;
            wasLiveRef.current = true;
            setVoiceError(null);
            setPhase('live');
            setActivity('quiet');
            if (isFirstConnect) {
              callStartedAtMsRef.current = Date.now();
              playVoiceChime('connect');
            }
            try {
              ws.send(
                JSON.stringify({
                  type: 'session.update',
                  session: {
                    turn_detection: turnDetectionForPacing(
                      vadPacingRef.current,
                      micPrefRef.current.sensitivity,
                    ),
                    screenVisionEnabled: screenVisionEnabledRef.current,
                    screenFramePull: true,
                  },
                }),
              );
            } catch {
              // ignore
            }
            startMeteringLoop();
            await setupMicCapture();
          };

          ws.onmessage = (ev) => {
            if (typeof ev.data !== 'string') return;
            try {
              const msg = JSON.parse(ev.data) as {
                type?: string;
                delta?: string;
                audio?: string;
                mimeType?: string;
                transcript?: string;
                response_id?: string;
                item_id?: string;
                item?: { id?: string; role?: string };
                response?: { id?: string };
                session?: { callId?: string; id?: string };
              };

              const isStaleCancelledEvent = () => {
                const msgRespId = msg.response?.id ?? msg.response_id;
                const msgItemId = msg.item?.id ?? msg.item_id;
                if (msgRespId && cancelledRespIdsRef.current.has(msgRespId)) return true;
                if (msgItemId && cancelledItemIdsRef.current.has(msgItemId)) return true;
                if (awaitingNewResponseAfterBargeInRef.current && !msgRespId && !msgItemId) return true;
                return false;
              };

              if (msg.type === 'session.created') {
                clearDwellTimer();
                reconnectAttemptRef.current = 0;
                if (msg.session?.callId) {
                  callIdRef.current = msg.session.callId;
                }
              } else if (msg.type === 'voice.ended') {
                const endMsg = msg as {
                  endedBy?: string;
                  reason?: string;
                  waitForPlayback?: boolean;
                  estimatedAudioMs?: number;
                };
                const ending =
                  endMsg.endedBy === 'agent'
                    ? 'agent-ended'
                    : endMsg.endedBy === 'system'
                      ? 'system-ended'
                      : 'remote-closed';
                const reason = typeof endMsg.reason === 'string' && endMsg.reason.trim() ? endMsg.reason.trim() : undefined;
                if (remoteHangupRef.current?.timer) {
                  clearTimeout(remoteHangupRef.current.timer);
                }
                const hasAudioInFlight =
                  activePcmSourcesRef.current.size > 0 ||
                  Boolean(activeAudioRef.current) ||
                  pendingMp3DecodesRef.current > 0 ||
                  mp3QueueRef.current.length > 0 ||
                  fallbackTtsPendingRef.current;
                const safetyWaitMs = Math.max(
                  15_000,
                  Math.min(60_000, Math.round((endMsg.estimatedAudioMs ?? 0) * 1.5 + 5_000)),
                );
                const delayMs = endMsg.waitForPlayback !== false && hasAudioInFlight ? safetyWaitMs : 350;
                const timer = setTimeout(() => {
                  finalizeRemoteHangupRef.current({ ending, reason, showToast: true });
                }, delayMs);
                remoteHangupRef.current = { ending, ...(reason ? { reason } : {}), timer };
              } else if (msg.type === 'voice.request_screen_frame') {
                const req = msg as { requestId?: string; force?: boolean };
                void pushLiveScreenFrameRef.current(req.force !== false, req.requestId);
              } else if (msg.type === 'voice.task_cancelled') {
                setCancellingTask(false);
                const ok = (msg as { cancelled?: boolean }).cancelled !== false;
                pushToast(
                  ok
                    ? bi('已取消当前运行任务', 'Cancelled running task', langRef.current)
                    : bi('当前没有正在执行的任务', 'No running task to cancel', langRef.current),
                  ok ? 'success' : 'info',
                );
              } else if (msg.type === 'input_audio_buffer.speech_started') {
                triggerBargeIn();
                activityRef.current = 'caller-speaking';
                setActivity('caller-speaking');
              } else if (msg.type === 'input_audio_buffer.speech_stopped') {
                vadRef.current?.reset();
                setActivity('agent-thinking');
              } else if (msg.type === 'response.created') {
                awaitingNewResponseAfterBargeInRef.current = false;
                commitPendingBotLine();
                receivedMp3RespRef.current = null;
                receivedAudioRespRef.current = null;
                responseDoneForRespIdRef.current = null;
                activeRespIdRef.current = msg.response?.id ?? msg.response_id ?? `bot-${Date.now()}`;
                activeOutputItemIdRef.current = null;
                setActivity('agent-thinking');
              } else if (msg.type === 'response.output_item.added' && msg.item?.id) {
                if (isStaleCancelledEvent()) return;
                activeOutputItemIdRef.current = msg.item.id;
              } else if (msg.type === 'response.audio_transcript.delta' && msg.delta) {
                if (isStaleCancelledEvent()) return;
                if (!activeRespIdRef.current) {
                  activeRespIdRef.current = msg.response_id ?? msg.response?.id ?? `bot-${Date.now()}`;
                }
                currentRespTextRef.current += msg.delta;
                setStreamingBotLine(currentRespTextRef.current);
                setActivity('agent-speaking');
              } else if (msg.type === 'response.audio_transcript.done') {
                if (isStaleCancelledEvent()) return;
                commitPendingBotLine(
                  msg.response_id ?? msg.response?.id,
                  msg.transcript || currentRespTextRef.current,
                );
              } else if (msg.type === 'response.cancelled') {
                recordCancelledIds(msg.response?.id ?? msg.response_id, msg.item_id);
                commitPendingBotLine(msg.response?.id ?? msg.response_id);
                if (
                  !activeAudioRef.current &&
                  activePcmSourcesRef.current.size === 0 &&
                  pendingMp3DecodesRef.current === 0
                ) {
                  setActivity((prev) =>
                    prev === 'agent-speaking' || prev === 'agent-thinking' ? 'quiet' : prev,
                  );
                }
              } else if (msg.type === 'response.audio.mp3' && msg.audio) {
                if (isStaleCancelledEvent()) return;
                const effRespId = msg.response_id ?? activeRespIdRef.current ?? 'mp3';
                receivedMp3RespRef.current = effRespId;
                receivedAudioRespRef.current = effRespId;
                if (msg.item_id) activeOutputItemIdRef.current = msg.item_id;
                void playAudioPayload(msg.audio, msg.mimeType || 'audio/mpeg', msg.item_id);
              } else if (msg.type === 'response.audio.delta' && msg.delta) {
                if (isStaleCancelledEvent()) return;
                if (msg.item_id && !activeOutputItemIdRef.current) {
                  activeOutputItemIdRef.current = msg.item_id;
                }
                // Host emits a silent 480-byte delta alongside response.audio.mp3; skip if MP3 already active
                if (receivedMp3RespRef.current !== msg.response_id && !activeAudioRef.current) {
                  const effRespId = msg.response_id ?? activeRespIdRef.current ?? 'pcm';
                  const samples = pcm16Base64ToFloat32(msg.delta);
                  if (samples.some((s) => s !== 0)) {
                    receivedAudioRespRef.current = effRespId;
                  }
                  playPcm16DeltaChunk(msg.delta, msg.item_id);
                }
              } else if (
                msg.type === 'conversation.item.input_audio_transcription.completed' &&
                msg.transcript
              ) {
                const tr = msg.transcript.trim();
                if (tr) {
                  commitPendingBotLine();
                  setTranscriptLines((prev) =>
                    appendVoiceTranscriptLine(prev, {
                      id: msg.item_id ?? `user-${Date.now()}`,
                      role: 'user',
                      text: tr,
                      timestampMs: Date.now(),
                    }),
                  );
                }
                setActivity('agent-thinking');
              } else if (msg.type === 'voice.main_thread_update') {
                const upd = msg as { kind?: string; summary?: string };
                const cleanSum = (upd.summary ?? '').trim();
                const noticeText =
                  upd.kind === 'approval-needed'
                    ? bi(
                        `后台任务需要审批：${cleanSum || '请查看聊天窗口'}`,
                        `Background task needs approval: ${cleanSum || 'check chat'}`,
                        langRef.current,
                      )
                    : bi(
                        `后台任务已完成${cleanSum ? `：${cleanSum}` : ''}`,
                        `Background task completed${cleanSum ? `: ${cleanSum}` : ''}`,
                        langRef.current,
                      );
                pushToast(noticeText, upd.kind === 'approval-needed' ? 'warning' : 'success');
              } else if (msg.type === 'error') {
                const errPayload = msg as {
                  error?: { code?: string; message?: string };
                  code?: string;
                  message?: string;
                };
                const errCode = errPayload.error?.code ?? errPayload.code;
                const rawErrMsg = errPayload.error?.message ?? errPayload.message;
                const friendlyMsg =
                  errCode === 'stt_unavailable'
                    ? bi(
                        '语音识别 (STT) 服务异常或未配置，请在管理后台检查语音识别配置',
                        'Speech-to-text (STT) is unavailable or unconfigured. Check Admin voice settings.',
                        langRef.current,
                      )
                    : errCode === 'tts_unavailable'
                      ? bi(
                          '语音合成 (TTS) 服务异常或未配置，请在管理后台检查 TTS 配置',
                          'Text-to-speech (TTS) is unavailable or unconfigured. Check Admin voice settings.',
                          langRef.current,
                        )
                      : errCode === 'voice_llm_failed'
                        ? bi(
                            `语音模型调用失败：${rawErrMsg || '请检查模型配置'}`,
                            `Voice model failed: ${rawErrMsg || 'check model configuration'}`,
                            langRef.current,
                          )
                        : errCode === 'voice_empty_reply'
                          ? bi(
                              `语音模型返回空内容：${rawErrMsg || '可尝试降低推理强度或切换更快的通话模型'}`,
                              `Voice model returned an empty reply: ${rawErrMsg || 'try lowering effort or choosing a faster voice model'}`,
                              langRef.current,
                            )
                          : rawErrMsg || bi('语音服务异常，请重试', 'Voice service error, please retry', langRef.current);
                setActivity('quiet');
                setVoiceError(friendlyMsg);
                pushToast(friendlyMsg, 'danger');
              } else if (msg.type === 'response.done') {
                if (isStaleCancelledEvent()) return;
                const respId = msg.response?.id ?? msg.response_id ?? activeRespIdRef.current ?? 'done';
                responseDoneForRespIdRef.current = respId;
                const committed = commitPendingBotLine(respId);
                const finalText =
                  committed ||
                  (respId && lastCommittedRespRef.current?.id === respId
                    ? lastCommittedRespRef.current.text
                    : '');
                const alreadyPlayedOrPending =
                  receivedAudioRespRef.current === respId ||
                  receivedMp3RespRef.current === respId ||
                  pendingMp3DecodesRef.current > 0 ||
                  Boolean(activeAudioRef.current) ||
                  activePcmSourcesRef.current.size > 0;
                if (finalText) {
                  if (!alreadyPlayedOrPending && !speakerMutedRef.current) {
                    fallbackTtsPendingRef.current = true;
                    void api
                      .synthesizeSpeech(finalText, agentId, selectedVoiceRef.current || undefined)
                      .then((res) => {
                        if (
                          !cancelled &&
                          !userEndedRef.current &&
                          !cancelledRespIdsRef.current.has(respId) &&
                          res?.audio
                        ) {
                          receivedAudioRespRef.current = respId;
                          void playAudioPayload(
                            res.audio,
                            res.mimeType || 'audio/mpeg',
                            activeOutputItemIdRef.current ?? undefined,
                          );
                        }
                      })
                      .catch(() => {
                        setActivity('quiet');
                      })
                      .finally(() => {
                        fallbackTtsPendingRef.current = false;
                        if (
                          activePcmSourcesRef.current.size === 0 &&
                          !activeAudioRef.current &&
                          pendingMp3DecodesRef.current === 0 &&
                          mp3QueueRef.current.length === 0
                        ) {
                          sendPlaybackDoneIfIdle();
                        }
                      });
                  } else {
                    sendPlaybackDoneIfIdle();
                  }
                } else {
                  sendPlaybackDoneIfIdle();
                }
              }
            } catch {
              // ignore malformed frame
            }
          };

          ws.onerror = () => {
            handleDisconnect(
              bi(
                '语音 WebSocket 连接异常，正在尝试重连…',
                'Voice WebSocket error, reconnecting…',
                langRef.current,
              ),
            );
          };

          ws.onclose = (ev) => {
            handleDisconnect(
              ev.reason || (ev.code !== 1000 ? `WebSocket closed (${ev.code})` : undefined),
              ev.code,
            );
          };
        })
        .catch((err) => {
          if (cancelled || userEndedRef.current) return;
          const msg =
            err instanceof Error && err.message.trim()
              ? err.message
              : bi('语音通话不可用', 'Voice call unavailable', langRef.current);
          setVoiceError(msg);
          scheduleReconnect(msg);
        });
    };

    retryConnectRef.current = () => {
      if (cancelled || userEndedRef.current) return;
      reconnectAttemptRef.current = 0;
      setVoiceError(null);
      setPhase('connecting');
      clearDwellTimer();
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      cleanupAttemptResources();
      startSession();
    };

    startSession();

    return () => {
      cancelled = true;
      retryConnectRef.current = null;
      clearRemoteHangup();
      clearDwellTimer();
      startMicRef.current = null;
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      stopActiveAudio();
      cleanupMicNodes();
      try {
        speakerAnalyserRef.current?.disconnect();
      } catch {
        // ignore
      }
      speakerAnalyserRef.current = null;
      try {
        void audioCtxRef.current?.close();
      } catch {
        // ignore
      }
      audioCtxRef.current = null;
      try {
        wsRef.current?.send(JSON.stringify({ type: 'session.close' }));
      } catch {
        // ignore
      }
      wsRef.current?.close();
      wsRef.current = null;
      cleanupWebScreenVision();
    };
  }, [
    agentId,
    hostId,
    pushToast,
    clearRemoteHangup,
    cleanupWebScreenVision,
    ensureAudioContext,
    ensureSpeakerAnalyser,
    playAudioPayload,
    playPcm16DeltaChunk,
    stopActiveAudio,
    triggerBargeIn,
  ]);

  // Periodic microphone stall/silence monitor while unmuted and live
  useEffect(() => {
    if (!agentId || phase !== 'live') return;
    const timer = setInterval(() => {
      micMonitorRef.current?.setMuted(mutedRef.current);
      micMonitorRef.current?.check();
    }, 1500);
    return () => clearInterval(timer);
  }, [agentId, phase]);

  // Capture & send a live screen frame over the voice WS (`input_image.update`)
  const pushLiveScreenFrame = useCallback(async (force = false, requestId?: string): Promise<boolean> => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (!screenVisionEnabledRef.current) {
      if (requestId) {
        try {
          ws.send(JSON.stringify({ type: 'input_image.update', requestId, unavailable: true }));
        } catch {
          // ignore
        }
      }
      return false;
    }
    const desktopVoice = getDesktopBridge()?.voice;
    if (desktopVoice?.captureScreenFrame) {
      try {
        const res = await desktopVoice.captureScreenFrame({
          callId: callIdRef.current || undefined,
          includeContext: true,
          force,
        });
        if (res.ok && (res.images.length > 0 || res.note)) {
          ws.send(
            JSON.stringify({
              type: 'input_image.update',
              ...(requestId ? { requestId } : {}),
              ...(res.images[0] ? { image: res.images[0] } : {}),
              ...(res.note ? { note: res.note } : {}),
              capturedAtMs: res.capturedAtMs || Date.now(),
            }),
          );
          return true;
        }
        if (requestId) {
          ws.send(
            JSON.stringify({
              type: 'input_image.update',
              requestId,
              ...(res.skippedReason === 'unchanged' ? { unchanged: true } : { unavailable: true }),
            }),
          );
        }
      } catch {
        if (requestId) {
          try {
            ws.send(JSON.stringify({ type: 'input_image.update', requestId, unavailable: true }));
          } catch {
            // ignore
          }
        }
      }
      return false;
    }
    const stream = webScreenStreamRef.current;
    const video = webScreenVideoRef.current;
    const track = stream?.getVideoTracks?.()[0];
    if (!stream || !track || track.readyState !== 'live') {
      if (requestId) {
        try {
          ws.send(JSON.stringify({ type: 'input_image.update', requestId, unavailable: true }));
        } catch {
          // ignore
        }
      }
      return false;
    }
    const now = Date.now();
    if (!force && !requestId && now - webScreenLastCaptureMsRef.current < 1000) return false;
    webScreenLastCaptureMsRef.current = now;
    let bitmap: ImageBitmap | null = null;
    try {
      const ImageCaptureCtor = (
        globalThis as unknown as {
          ImageCapture?: new (t: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> };
        }
      ).ImageCapture;
      if (typeof ImageCaptureCtor === 'function') {
        try {
          bitmap = await new ImageCaptureCtor(track).grabFrame();
        } catch {
          bitmap = null;
        }
      }
      const srcW = bitmap ? bitmap.width : (video?.videoWidth ?? 0);
      const srcH = bitmap ? bitmap.height : (video?.videoHeight ?? 0);
      if (srcW <= 0 || srcH <= 0) {
        if (requestId) {
          ws.send(JSON.stringify({ type: 'input_image.update', requestId, unavailable: true }));
        }
        return false;
      }
      const maxEdge = 1280;
      const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      const c2d = canvas.getContext('2d');
      if (!c2d) return false;
      if (bitmap) {
        c2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      } else if (video) {
        c2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      const dataUrl = canvas.toDataURL('image/jpeg', 0.68);
      if (dataUrl.startsWith('data:image/jpeg;base64,')) {
        const step = Math.max(1, Math.floor(dataUrl.length / 64));
        let samples = '';
        for (let i = 23; i < dataUrl.length && samples.length < 64; i += step) {
          samples += dataUrl[i];
        }
        const prevFp = webScreenLastFpRef.current;
        if (!force && !requestId && prevFp) {
          const sizeDelta = Math.abs(dataUrl.length - prevFp.len) / Math.max(1, prevFp.len);
          if (sizeDelta <= 0.015 && samples === prevFp.samples) {
            return false;
          }
        }
        webScreenLastFpRef.current = { len: dataUrl.length, samples };
        ws.send(
          JSON.stringify({
            type: 'input_image.update',
            ...(requestId ? { requestId } : {}),
            image: dataUrl,
            capturedAtMs: now,
          }),
        );
        return true;
      }
    } catch {
      if (requestId) {
        try {
          ws.send(JSON.stringify({ type: 'input_image.update', requestId, unavailable: true }));
        } catch {
          // ignore
        }
      }
    } finally {
      try {
        bitmap?.close();
      } catch {
        // ignore
      }
    }
    return false;
  }, []);
  pushLiveScreenFrameRef.current = pushLiveScreenFrame;

  // Trigger a screen-vision frame whenever user begins speaking while enabled
  useEffect(() => {
    if (!screenVisionEnabled || activity !== 'caller-speaking' || phase !== 'live') return;
    void pushLiveScreenFrame(false);
  }, [screenVisionEnabled, activity, phase, pushLiveScreenFrame]);

  // Periodically refresh screen frames while live vision is enabled (diff-deduped on desktop & web)
  useEffect(() => {
    if (!screenVisionEnabled || phase !== 'live') return;
    const timer = setInterval(() => {
      void pushLiveScreenFrame(false);
    }, 3000);
    return () => clearInterval(timer);
  }, [screenVisionEnabled, phase, pushLiveScreenFrame]);

  const sendScreenVisionSessionState = useCallback((enabled: boolean) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(
        JSON.stringify({
          type: 'session.update',
          session: { screenVisionEnabled: enabled, screenFramePull: true },
        }),
      );
      if (!enabled) {
        ws.send(JSON.stringify({ type: 'input_image.clear' }));
      }
    } catch {
      // ignore
    }
  }, []);

  const toggleScreenVision = useCallback(async () => {
    if (screenVisionEnabledRef.current) {
      screenVisionEnabledRef.current = false;
      setScreenVisionEnabled(false);
      cleanupWebScreenVision();
      sendScreenVisionSessionState(false);
      void getDesktopBridge()?.voice?.resetVisionSession(callIdRef.current || undefined);
      return;
    }
    const desktopVoice = getDesktopBridge()?.voice;
    if (desktopVoice?.captureScreenFrame) {
      screenVisionEnabledRef.current = true;
      setScreenVisionEnabled(true);
      sendScreenVisionSessionState(true);
      await desktopVoice.resetVisionSession(callIdRef.current || undefined);
      await pushLiveScreenFrame(true);
      pushToast(bi('已开启实时看屏幕', 'Live screen vision enabled', lang), 'info');
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
      pushToast(bi('当前浏览器不支持屏幕共享', 'Screen sharing is not supported here', lang), 'warning');
      return;
    }
    const setupSeq = ++screenVisionSetupSeqRef.current;
    let localStream: MediaStream | null = null;
    let localVideo: HTMLVideoElement | null = null;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      localStream = stream;
      if (
        !isMountedRef.current ||
        userEndedRef.current ||
        !activeCallAgentIdRef.current ||
        setupSeq !== screenVisionSetupSeqRef.current
      ) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const video = document.createElement('video');
      localVideo = video;
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.style.position = 'fixed';
      video.style.width = '1px';
      video.style.height = '1px';
      video.style.opacity = '0.001';
      video.style.pointerEvents = 'none';
      video.style.left = '0';
      video.style.top = '0';
      video.style.zIndex = '-1';
      webScreenStreamRef.current = stream;
      webScreenVideoRef.current = video;
      document.body.appendChild(video);
      await video.play();
      if (
        !isMountedRef.current ||
        userEndedRef.current ||
        !activeCallAgentIdRef.current ||
        setupSeq !== screenVisionSetupSeqRef.current
      ) {
        cleanupWebScreenVision();
        return;
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        screenVisionEnabledRef.current = false;
        setScreenVisionEnabled(false);
        cleanupWebScreenVision();
        sendScreenVisionSessionState(false);
      });
      screenVisionEnabledRef.current = true;
      setScreenVisionEnabled(true);
      sendScreenVisionSessionState(true);
      await pushLiveScreenFrame(true);
      pushToast(bi('已开启实时看屏幕', 'Live screen vision enabled', lang), 'info');
    } catch {
      const cleanedStream = webScreenStreamRef.current;
      const cleanedVideo = webScreenVideoRef.current;
      cleanupWebScreenVision();
      if (localStream && localStream !== cleanedStream) {
        localStream.getTracks().forEach((t) => t.stop());
      }
      if (localVideo && localVideo !== cleanedVideo) {
        try {
          localVideo.pause();
          localVideo.srcObject = null;
          localVideo.remove();
        } catch {
          // ignore DOM cleanup errors
        }
      }
      if (isMountedRef.current) {
        pushToast(bi('已取消屏幕共享', 'Screen sharing cancelled', lang), 'info');
      }
    }
  }, [cleanupWebScreenVision, lang, pushLiveScreenFrame, pushToast, sendScreenVisionSessionState]);

  const handleCancelRunningTask = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || cancellingTask) return;
    setCancellingTask(true);
    try {
      ws.send(JSON.stringify({ type: 'voice.cancel_task', reason: 'caller_requested' }));
    } catch {
      setCancellingTask(false);
    }
  }, [cancellingTask]);

  const sendVoiceTextRef = useRef<(text: string) => boolean>(() => false);

  const activeCallAgentIdRef = useRef<string | null>(agentId);
  activeCallAgentIdRef.current = agentId;
  const callBarShownKeyRef = useRef<string | null>(null);
  const callBarLastSentRef = useRef<{
    agentName?: string;
    phase?: string;
    activity?: string;
    muted?: boolean;
    screenVisionEnabled?: boolean;
    elapsedSec?: number;
    streamingText?: string;
    caption?: string;
    transcriptLen?: number;
    lastLineId?: string;
    lastLineText?: string;
  } | null>(null);
  const callBarThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callBarPendingPatchRef = useRef<Partial<DesktopCallBarState> | null>(null);
  const callBarLastFlushAtRef = useRef(0);

  const resetCallBarSync = useCallback(() => {
    if (callBarThrottleTimerRef.current !== null) {
      clearTimeout(callBarThrottleTimerRef.current);
      callBarThrottleTimerRef.current = null;
    }
    callBarPendingPatchRef.current = null;
    callBarShownKeyRef.current = null;
    callBarLastSentRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      resetCallBarSync();
      if (activeCallAgentIdRef.current) {
        void getDesktopBridge()?.callBar?.hide().catch(() => undefined);
      }
    };
  }, [resetCallBarSync]);

  const callAgentName = agent?.name ?? '';
  const callAgentAvatarColor = (agent as { avatarColor?: string } | undefined)?.avatarColor;
  const callAgentAvatarShape = (agent as { avatarShape?: string } | undefined)?.avatarShape;
  const callAgentAvatarStyle = (agent as { avatarStyle?: string } | undefined)?.avatarStyle;
  const callAgentAvatarUrl = (agent as { avatarUrl?: string } | undefined)?.avatarUrl;

  // Sync live call state to Desktop floating CallBar
  useEffect(() => {
    const callBar = getDesktopBridge()?.callBar;
    if (!callBar || !agentId || !agent || phase === 'ending' || userEndedRef.current) {
      resetCallBarSync();
      return;
    }
    const mappedPhase: DesktopCallBarState['phase'] =
      phase === 'live'
        ? 'live'
        : phase === 'connecting' || phase === 'reconnecting'
          ? 'connecting'
          : phase === 'failed'
            ? 'failed'
            : 'ended';
    const lastLine = transcriptLines.length > 0 ? transcriptLines[transcriptLines.length - 1] : undefined;
    const captionText = streamingBotLine || lastLine?.text;
    const nextStreaming = streamingBotLine || undefined;

    if (callBarShownKeyRef.current !== agentId) {
      resetCallBarSync();
      callBarShownKeyRef.current = agentId;
      callBarLastSentRef.current = {
        agentName: callAgentName,
        phase: mappedPhase,
        activity,
        muted,
        screenVisionEnabled,
        elapsedSec,
        streamingText: nextStreaming,
        caption: captionText,
        transcriptLen: transcriptLines.length,
        lastLineId: lastLine?.id,
        lastLineText: lastLine?.text,
      };
      callBarLastFlushAtRef.current = Date.now();
      void callBar
        .show({
          agentId,
          agentName: callAgentName,
          avatarColor: callAgentAvatarColor,
          avatarShape: callAgentAvatarShape,
          avatarStyle: callAgentAvatarStyle,
          avatarUrl: callAgentAvatarUrl,
          phase: mappedPhase,
          activity,
          caption: captionText,
          transcript: transcriptLines.slice(-30).map((l) => ({
            id: l.id,
            role: l.role,
            text: l.text,
            timestampMs: l.timestampMs,
          })),
          streamingText: nextStreaming,
          muted,
          screenVisionEnabled,
          elapsedSec,
        })
        .catch(() => undefined);
      return;
    }

    const prev = callBarLastSentRef.current ?? {};
    const patch: Partial<DesktopCallBarState> = {};
    let hasImmediateChange = false;

    if (callAgentName !== prev.agentName) {
      patch.agentName = callAgentName;
      hasImmediateChange = true;
    }
    if (mappedPhase !== prev.phase) {
      patch.phase = mappedPhase;
      hasImmediateChange = true;
    }
    if (activity !== prev.activity) {
      patch.activity = activity;
      hasImmediateChange = true;
    }
    if (muted !== prev.muted) {
      patch.muted = muted;
      hasImmediateChange = true;
    }
    if (screenVisionEnabled !== prev.screenVisionEnabled) {
      patch.screenVisionEnabled = screenVisionEnabled;
      hasImmediateChange = true;
    }
    if (
      transcriptLines.length !== prev.transcriptLen ||
      lastLine?.id !== prev.lastLineId ||
      lastLine?.text !== prev.lastLineText
    ) {
      patch.transcript = transcriptLines.slice(-30).map((l) => ({
        id: l.id,
        role: l.role,
        text: l.text,
        timestampMs: l.timestampMs,
      }));
      hasImmediateChange = true;
    }
    if (elapsedSec !== prev.elapsedSec) {
      patch.elapsedSec = elapsedSec;
    }
    if (nextStreaming !== prev.streamingText) {
      patch.streamingText = nextStreaming;
    }
    if (captionText !== prev.caption) {
      patch.caption = captionText;
    }

    if (Object.keys(patch).length === 0) return;

    callBarLastSentRef.current = {
      agentName: callAgentName,
      phase: mappedPhase,
      activity,
      muted,
      screenVisionEnabled,
      elapsedSec,
      streamingText: nextStreaming,
      caption: captionText,
      transcriptLen: transcriptLines.length,
      lastLineId: lastLine?.id,
      lastLineText: lastLine?.text,
    };

    const flushUpdate = (merged: Partial<DesktopCallBarState>) => {
      callBarPendingPatchRef.current = null;
      callBarLastFlushAtRef.current = Date.now();
      if (typeof callBar.updateState === 'function') {
        void callBar.updateState(merged).catch(() => undefined);
      }
    };

    const merged = { ...(callBarPendingPatchRef.current ?? {}), ...patch };
    if (hasImmediateChange) {
      if (callBarThrottleTimerRef.current !== null) {
        clearTimeout(callBarThrottleTimerRef.current);
        callBarThrottleTimerRef.current = null;
      }
      flushUpdate(merged);
      return;
    }

    callBarPendingPatchRef.current = merged;
    const elapsedSinceFlush = Date.now() - callBarLastFlushAtRef.current;
    const CALL_BAR_UPDATE_THROTTLE_MS = 150;
    if (elapsedSinceFlush >= CALL_BAR_UPDATE_THROTTLE_MS && callBarThrottleTimerRef.current === null) {
      flushUpdate(merged);
    } else if (callBarThrottleTimerRef.current === null) {
      callBarThrottleTimerRef.current = setTimeout(() => {
        callBarThrottleTimerRef.current = null;
        if (callBarPendingPatchRef.current && callBarShownKeyRef.current === agentId) {
          flushUpdate(callBarPendingPatchRef.current);
        }
      }, Math.max(16, CALL_BAR_UPDATE_THROTTLE_MS - elapsedSinceFlush));
    }
  }, [
    agentId,
    agent,
    callAgentName,
    callAgentAvatarColor,
    callAgentAvatarShape,
    callAgentAvatarStyle,
    callAgentAvatarUrl,
    phase,
    activity,
    muted,
    screenVisionEnabled,
    elapsedSec,
    streamingBotLine,
    transcriptLines,
    resetCallBarSync,
  ]);

  useEffect(() => {
    const callBar = getDesktopBridge()?.callBar;
    if (!callBar || !agentId) return;
    const unsubAction = callBar.onAction((action) => {
      if (action === 'toggle-mute') {
        const next = !mutedRef.current;
        setMuted(next);
        if (next) vadRef.current?.reset();
        streamRef.current?.getAudioTracks().forEach((t) => {
          t.enabled = !next;
        });
      } else if (action === 'toggle-vision') {
        void toggleScreenVision();
      } else if (action === 'hangup') {
        clearRemoteHangup();
        userEndedRef.current = true;
        try {
          wsRef.current?.send(JSON.stringify({ type: 'session.close' }));
        } catch {
          // ignore
        }
        wsRef.current?.close(1000, 'User ended call from CallBar');
        streamRef.current?.getTracks().forEach((t) => t.stop());
        cleanupWebScreenVision();
        void callBar.hide().catch(() => undefined);
        setVoiceCallAgentId(null);
      }
    });
    const unsubText = callBar.onTextInput?.((text) => {
      sendVoiceTextRef.current(text);
    });
    const unsubVoicePick = getDesktopBridge()?.screenPick?.onVoicePicked?.((item) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !item?.screenshot?.base64) return;
      const appLabel = item.target?.appName
        ? `${item.target.appName}${item.target.label ? ` — ${item.target.label}` : ''}`
        : 'screen region';
      try {
        ws.send(
          JSON.stringify({
            type: 'input_image.update',
            image: `data:image/png;base64,${item.screenshot.base64}`,
            note: `A picture of what the caller just picked on their screen (${appLabel}).`,
          }),
        );
        void callBar
          .updateState({
            caption: `已发送屏幕选区给 ${agent?.name || 'Bot'}（${appLabel}）`,
          })
          .catch(() => undefined);
      } catch {
        // ignore transient WS send errors
      }
    });
    return () => {
      unsubAction();
      unsubText?.();
      unsubVoicePick?.();
    };
  }, [agentId, agent?.name, clearRemoteHangup, setVoiceCallAgentId, toggleScreenVision]);

  if (!agentId || !agent) return null;

  const endCall = () => {
    clearRemoteHangup();
    userEndedRef.current = true;
    cleanupWebScreenVision();
    void getDesktopBridge()?.callBar?.hide().catch(() => undefined);
    void getDesktopBridge()?.voice?.resetVisionSession(callIdRef.current || undefined);
    setPhase('ending');
    setMinimized(false);
    stopActiveAudio();
    playVoiceChime('disconnect');

    const endedAtMs = Date.now();
    const callId = callIdRef.current || `vcall-${endedAtMs}`;
    const startedAtMs = callStartedAtMsRef.current || endedAtMs;
    const durationMs = Math.max(elapsedSec * 1000, endedAtMs - startedAtMs);

    if (wasLiveRef.current || elapsedSec > 0 || transcriptLines.length > 0) {
      useChatStore.getState().upsertOptimisticVoiceReceipt(agent.id, {
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns: transcriptLines.map((l) => ({
          id: l.id,
          speaker: l.role,
          text: l.text,
          timestampMs: l.timestampMs ?? endedAtMs,
        })),
      });
      // Post-call feedback sheet intentionally disabled per user preference.
    }

    try {
      wsRef.current?.send(JSON.stringify({ type: 'session.close' }));
    } catch {
      // ignore
    }
    wsRef.current?.close(1000, 'User ended call');
    streamRef.current?.getTracks().forEach((t) => t.stop());
    void useChatStore.getState().refreshTail(agent.id);
    setVoiceCallAgentId(null);
  };

  // When user navigates to another bot (or mobile list view), keep the call alive silently
  // while HiddenCallButton renders the green pulsing mm:ss duration pill.
  const isNavigatedAway =
    hiddenByNav || (selectedAgentId !== null && selectedAgentId !== agentId);
  if (isNavigatedAway) {
    return null;
  }

  const applyVadPacing = (nextPacing: VoiceVadPacing) => {
    const resolved = resolveVoiceVadPacing(nextPacing);
    setVadPacing(resolved);
    vadPacingRef.current = resolved;
    writeStoredVoicePref(hostId, agent.id, {
      voiceId: selectedVoice,
      speed,
      language: selectedLanguage,
      vadPacing: resolved,
    });
    vadRef.current?.updateConfig({
      enabled: resolved !== 'manual',
      silenceMs: silenceMsForPacing(resolved),
    });
    setPrefFeedback(phase === 'live' ? 'applied' : 'saved');
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              turn_detection: turnDetectionForPacing(resolved, micPrefRef.current.sensitivity),
            },
          }),
        );
      } catch {
        // ignore
      }
    }
  };

  const applyVoicePref = (nextVoice: string, rawSpeed: number, nextLanguage = selectedLanguage) => {
    const nextSpeed = clampVoiceSpeed(rawSpeed);
    setSelectedVoice(nextVoice);
    setSpeed(nextSpeed);
    setSelectedLanguage(nextLanguage);
    writeStoredVoicePref(hostId, agent.id, {
      voiceId: nextVoice,
      speed: nextSpeed,
      language: nextLanguage,
      vadPacing: vadPacingRef.current,
    });
    upsertAgent({
      ...agent,
      voice: {
        ...(nextVoice ? { id: nextVoice, voiceId: nextVoice } : {}),
        speed: nextSpeed,
      },
    } as typeof agent);

    const isLiveConnected = phase === 'live';
    setPrefFeedback(isLiveConnected ? 'applied' : 'saved');

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              ...(nextVoice ? { voice: nextVoice } : {}),
              speed: nextSpeed,
              ...(nextLanguage !== 'auto' ? { language: nextLanguage } : {}),
              turn_detection: turnDetectionForPacing(
                vadPacingRef.current,
                micPrefRef.current.sensitivity,
              ),
            },
          }),
        );
      } catch {
        // ignore
      }
    }

    void api
      .updateVoicePreference(agent.id, {
        ...(nextVoice ? { id: nextVoice, voiceId: nextVoice } : { voiceId: '' }),
        speed: nextSpeed,
      })
      .then((res) => {
        if (res && typeof res === 'object' && 'applied' in res) {
          setPrefFeedback(res.applied ? 'applied' : 'saved');
        }
      })
      .catch(() => undefined);
  };

  const sendVoiceText = (rawText: string): boolean => {
    const text = rawText.trim();
    if (!text) return false;
    commitPendingBotLine();
    triggerBargeIn();
    setTranscriptLines((prev) =>
      appendVoiceTranscriptLine(prev, {
        id: `local-user-${Date.now()}`,
        role: 'user',
        text,
        timestampMs: Date.now(),
      }),
    );
    setActivity('agent-thinking');

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (screenVisionEnabledRef.current) {
        void pushLiveScreenFrameRef.current(true);
      }
      try {
        ws.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text }],
            },
          }),
        );
        ws.send(JSON.stringify({ type: 'response.create' }));
        return true;
      } catch {
        // fall back below
      }
    }

    if (agentId) {
      void api
        .sendPrompt({ agentId, prompt: text, clientNonce: generateNonce() })
        .catch(() => undefined);
      return true;
    }

    pushToast(bi('语音连接尚未就绪，请稍候重试', 'Voice connection is not ready yet', lang), 'warning');
    return false;
  };
  sendVoiceTextRef.current = sendVoiceText;

  const handleSendVoiceText = (e: React.FormEvent) => {
    e.preventDefault();
    const text = liveInput.trim();
    if (!text) return;
    setLiveInput('');
    sendVoiceText(text);
  };

  const statusText =
    phase === 'connecting'
      ? bi('正在接通…', 'Connecting…', lang)
      : phase === 'reconnecting'
        ? bi('网络重连中…', 'Reconnecting…', lang)
        : phase === 'failed'
          ? bi('连接失败', 'Connection failed', lang)
          : phase === 'ending'
            ? bi('已结束', 'Ended', lang)
            : activity === 'agent-thinking'
              ? bi('正在思考…', 'Thinking…', lang)
              : activity === 'agent-speaking'
                ? bi('正在回复…', 'Speaking…', lang)
                : activity === 'caller-speaking'
                  ? bi('正在倾听…', 'Listening…', lang)
                  : muted
                    ? bi('已静音', 'Muted', lang)
                    : bi('通话中', 'Live', lang);

  const renderMicPermissionBanner = () =>
    micStatus === 'denied' ? (
      <div
        data-testid="voice-mic-permission-banner"
        className="mx-4 mb-2 px-3 py-2 rounded-[14px] bg-amber-500/12 border border-amber-500/35 flex items-center justify-between gap-2 text-[12px]"
      >
        <div className="flex items-center gap-2 min-w-0 text-amber-700 dark:text-amber-300">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            {bi('麦克风权限被拒绝，请允许访问后重试', 'Microphone permission denied. Allow access and retry.', lang)}
          </span>
        </div>
        <button
          type="button"
          data-testid="voice-mic-retry-btn"
          onClick={() => {
            setMicStatus('idle');
            setMicFault(null);
            void startMicRef.current?.();
          }}
          className="h-6 px-2.5 rounded-full bg-amber-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer hover:opacity-90"
        >
          <RefreshCw className="w-3 h-3" />
          <span>{bi('重试', 'Retry', lang)}</span>
        </button>
      </div>
    ) : null;

  const renderSettingsBody = (includeSpeakerToggle = false) => (
    <div data-testid="voice-call-settings-panel" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">
          {bi('通话设置', 'Call Settings', lang)}
        </div>
        {includeSpeakerToggle && (
          <button
            type="button"
            data-testid="voice-call-speaker-btn"
            aria-pressed={speakerMuted}
            onClick={() => setSpeakerMuted((s) => !s)}
            className={`h-7 px-2.5 rounded-full border text-[11.5px] inline-flex items-center gap-1.5 cursor-pointer transition ${
              speakerMuted
                ? 'border-[var(--rok-danger)]/50 bg-[var(--rok-danger)]/10 text-[var(--rok-danger)]'
                : 'border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
            }`}
          >
            {speakerMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
            {speakerMuted ? bi('扬声器已关', 'Speaker Off', lang) : bi('扬声器已开', 'Speaker On', lang)}
          </button>
        )}
      </div>

      {/* Language selector */}
      {agentId && modelSummary?.profiles && modelSummary.profiles.length > 0 && (() => {
        const currentVoiceProfileId = modelSummary.botVoiceRoutes?.[agentId]?.profileId ?? '';
        const globalVoiceProfileId = modelSummary.voiceCallRoute?.profileId ?? '';
        return (
          <div className="space-y-1.5">
            <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
              {bi('通话模型', 'Voice Model', lang)}
            </div>
            <select
              data-testid="voice-call-model-select"
              value={currentVoiceProfileId}
              onChange={(e) => {
                const next = e.target.value;
                void switchBotVoiceModelRoute(agentId, { profileId: next || null })
                  .then(() => {
                    pushToast(
                      bi('已更新语音通话模型，下一句生效', 'Voice call model updated for next turn', lang),
                      'success',
                    );
                  })
                  .catch((err) => {
                    pushToast(err instanceof Error ? err.message : bi('切换失败', 'Switch failed', lang), 'danger');
                  });
              }}
              className="w-full h-8 px-2.5 rounded-lg border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[12px] text-[var(--rok-text-primary)] outline-none cursor-pointer"
            >
              <option value="">
                {globalVoiceProfileId
                  ? bi('跟随全局通话模型', 'Follow global voice model', lang)
                  : bi('跟随 Bot 模型', 'Follow Bot model', lang)}
              </option>
              {modelSummary.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.model} · {p.model}
                </option>
              ))}
            </select>
          </div>
        );
      })()}

      <div className="space-y-1.5">
        <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
          {bi('语言', 'Language', lang)}
        </div>
        <div data-testid="voice-call-language-chips" className="flex flex-wrap gap-1.5">
          {VOICE_LANGUAGES.map((item) => {
            const active = selectedLanguage === item.code;
            return (
              <button
                key={item.code}
                type="button"
                aria-pressed={active}
                onClick={() => applyVoicePref(selectedVoice, speed, item.code)}
                className={`h-7 px-2.5 rounded-full text-[12px] shrink-0 transition cursor-pointer border ${
                  active
                    ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                    : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
                }`}
              >
                {bi(item.zh, item.en, lang)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Voice selector */}
      <div className="space-y-1.5">
        <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
          {bi('音色', 'Voice', lang)}
        </div>
        <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
          {voicePills.map((vp) => {
            const active = selectedVoice === vp.id;
            return (
              <button
                key={vp.id || 'auto'}
                type="button"
                data-testid={`voice-pill-${vp.id || 'auto'}`}
                aria-pressed={active}
                onClick={() => applyVoicePref(vp.id, speed, selectedLanguage)}
                className={`h-7 px-3 rounded-full text-[12px] transition cursor-pointer border ${
                  active
                    ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                    : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
                }`}
              >
                {vp.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Speed slider + preset chips (0.5x, 0.75x, 1x, 1.25x, 1.5x, 2x) */}
      <div className="space-y-2">
        <div className="flex items-center gap-2.5">
          <span className="text-[12px] font-medium text-[var(--rok-text-secondary)] shrink-0">
            {bi('语速', 'Speed', lang)}
          </span>
          <input
            type="range"
            data-testid="voice-speed-slider"
            min="0.5"
            max="2.0"
            step="0.1"
            value={speed}
            onChange={(e) => applyVoicePref(selectedVoice, Number(e.target.value), selectedLanguage)}
            className="flex-1 accent-[var(--rok-text-primary)] cursor-pointer"
          />
          <span
            data-testid="voice-speed-value"
            className="text-[12.5px] font-mono tabular-nums font-medium w-10 text-right shrink-0"
          >
            {speed.toFixed(1)}×
          </span>
          <button
            type="button"
            data-testid="voice-speed-reset-btn"
            onClick={() => applyVoicePref(selectedVoice, 1.0, selectedLanguage)}
            className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] text-[var(--rok-text-secondary)] cursor-pointer shrink-0"
          >
            {bi('默认', 'Default', lang)}
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {SPEED_PRESETS.map((preset) => {
            const active = Math.abs(speed - preset) < 0.04;
            return (
              <button
                key={preset}
                type="button"
                aria-pressed={active}
                onClick={() => applyVoicePref(selectedVoice, preset, selectedLanguage)}
                className={`h-7 px-2.5 rounded-full text-[11.5px] font-mono transition cursor-pointer border ${
                  active
                    ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                    : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
                }`}
              >
                {formatSpeedChip(preset)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Turn pacing: 4 presets (fast / normal / long / manual commit) */}
      <div className="space-y-1.5">
        <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
          {bi('断句节奏', 'Turn pacing', lang)}
        </div>
        <div data-testid="voice-vad-pacing-chips" className="flex flex-wrap gap-1.5">
          {VOICE_VAD_PACING_OPTIONS.map((opt) => {
            const active = vadPacing === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`voice-vad-pacing-${opt.id}`}
                aria-pressed={active}
                onClick={() => applyVadPacing(opt.id)}
                className={`h-7 px-2.5 rounded-full text-[11.5px] transition cursor-pointer border ${
                  active
                    ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                    : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
                }`}
              >
                {bi(opt.zhLabel, opt.enLabel, lang)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Microphone input device, sensitivity, gain & AEC */}
      <div className="space-y-2.5 pt-2 border-t border-[var(--rok-border-subtle)]">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
              {bi('麦克风', 'Microphone', lang)}
            </span>
            <button
              type="button"
              data-testid="voice-call-mic-refresh-btn"
              onClick={() => void refreshMicDevices()}
              className="text-[11px] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              {bi('刷新', 'Refresh', lang)}
            </button>
          </div>
          <select
            data-testid="voice-call-mic-select"
            value={micPref.deviceId}
            onChange={(e) => {
              const next = writeMicPreferences({ deviceId: e.target.value });
              micPrefRef.current = next;
              setMicPref(next);
              if (phase === 'live') {
                void startMicRef.current?.();
              }
            }}
            className="w-full h-8 px-2.5 rounded-lg border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[12px] text-[var(--rok-text-primary)] outline-none cursor-pointer"
          >
            <option value="">{bi('系统默认麦克风', 'System default microphone', lang)}</option>
            {micDevices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label ||
                  (d.isDefault
                    ? bi('默认输入设备', 'Default input device', lang)
                    : d.isCommunications
                      ? bi('通信输入设备', 'Communications input device', lang)
                      : `${bi('麦克风', 'Microphone', lang)} (${d.deviceId.slice(0, 6)})`)}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <div className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
            {bi('收音灵敏度', 'Pickup Sensitivity', lang)}
          </div>
          <div data-testid="voice-mic-sensitivity-chips" className="flex flex-wrap gap-1.5">
            {(
              [
                { id: 'auto', zh: '自动增益', en: 'Auto' },
                { id: 'high', zh: '高灵敏（远场）', en: 'High (Far-field)' },
                { id: 'normal', zh: '标准', en: 'Standard' },
              ] as const
            ).map((opt) => {
              const active = micPref.sensitivity === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`voice-mic-sensitivity-${opt.id}`}
                  aria-pressed={active}
                  onClick={() => {
                    const next = writeMicPreferences({ sensitivity: opt.id });
                    micPrefRef.current = next;
                    setMicPref(next);
                    const th = getVadThresholdsForSensitivity(opt.id);
                    micAgcRef.current?.updateConfig({
                      enabled: next.autoBoost,
                      manualGain: next.inputGain,
                      targetRms: th.agcTargetRms,
                      maxGain: th.agcMaxGain,
                    });
                    vadRef.current?.updateConfig({
                      speechThreshold: th.clientSpeechThreshold,
                      silenceThreshold: th.clientSilenceThreshold,
                    });
                    const ws = wsRef.current;
                    if (ws && ws.readyState === WebSocket.OPEN) {
                      try {
                        ws.send(
                          JSON.stringify({
                            type: 'session.update',
                            session: {
                              turn_detection: turnDetectionForPacing(vadPacingRef.current, opt.id),
                            },
                          }),
                        );
                      } catch {
                        // ignore
                      }
                    }
                  }}
                  className={`h-7 px-2.5 rounded-full text-[11.5px] transition cursor-pointer border ${
                    active
                      ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                      : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
                  }`}
                >
                  {bi(opt.zh, opt.en, lang)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="text-[12px] font-medium text-[var(--rok-text-secondary)] shrink-0">
            {bi('麦克风增益', 'Input Gain', lang)}
          </span>
          <input
            type="range"
            data-testid="voice-mic-gain-slider"
            min="1.0"
            max="4.0"
            step="0.25"
            value={micPref.inputGain}
            onChange={(e) => {
              const gain = Number(e.target.value);
              const next = writeMicPreferences({ inputGain: gain });
              micPrefRef.current = next;
              setMicPref(next);
              micAgcRef.current?.updateConfig({ manualGain: next.inputGain });
            }}
            className="flex-1 accent-[var(--rok-text-primary)] cursor-pointer"
          />
          <span className="text-[12px] font-mono tabular-nums font-medium w-10 text-right shrink-0">
            {micPref.inputGain.toFixed(1)}×
          </span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-[var(--rok-text-secondary)]">
            {bi('通话回声消除', 'Echo Cancellation', lang)}
          </span>
          <button
            type="button"
            data-testid="voice-mic-aec-toggle"
            aria-pressed={micPref.callEchoCancellation}
            onClick={() => {
              const next = writeMicPreferences({
                callEchoCancellation: !micPref.callEchoCancellation,
              });
              micPrefRef.current = next;
              setMicPref(next);
              if (phase === 'live') {
                void startMicRef.current?.();
              }
            }}
            className={`h-7 px-2.5 rounded-full text-[11.5px] transition cursor-pointer border ${
              micPref.callEchoCancellation
                ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)] font-semibold text-[var(--rok-text-primary)]'
                : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/60'
            }`}
          >
            {micPref.callEchoCancellation ? bi('已开启', 'On', lang) : bi('已关闭', 'Off', lang)}
          </button>
        </div>
      </div>

      <p data-testid="voice-pref-feedback" className="text-[11.5px] text-[var(--rok-text-muted)] m-0">
        {prefFeedback === 'applied'
          ? bi('已保存 · 将从下一句回复开始生效', 'Applied from next reply', lang)
          : prefFeedback === 'saved'
            ? bi('已保存 · 将在下次通话生效', 'Saved for next call', lang)
            : bi(
                '设置按 Bot 保存，通话中更改从下一句回复开始生效。',
                'Saved per Bot. Changes apply starting from the next reply.',
                lang,
              )}
      </p>
    </div>
  );

  const handleManualCommit = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (screenVisionEnabledRef.current) {
      void pushLiveScreenFrameRef.current(true);
    }
    try {
      ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      vadRef.current?.reset();
      setActivity('agent-thinking');
    } catch {
      // ignore
    }
  };

  const renderReplyForm = () => (
    <form onSubmit={handleSendVoiceText} className="flex items-center gap-1.5">
      <input
        type="text"
        data-testid="voice-call-send-input"
        value={liveInput}
        onChange={(e) => setLiveInput(e.target.value)}
        placeholder={bi('输入并发送至当前语音通话…', 'Type to speak in live call…', lang)}
        className="flex-1 h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[12.5px] outline-none focus:ring-1 focus:ring-[var(--rok-blue-accent)]"
      />
      <button
        type="submit"
        data-testid="voice-call-send-btn"
        disabled={!liveInput.trim()}
        aria-label={bi('发送', 'Send', lang)}
        className="w-8 h-8 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center disabled:opacity-40 cursor-pointer shrink-0 transition active:scale-95"
      >
        <Send className="w-3.5 h-3.5" />
      </button>
    </form>
  );

  const renderTranscriptBody = (includeReplyForm = true) => (
    <div data-testid="voice-call-transcript-panel" className="space-y-2.5">
      <div ref={transcriptScrollRef} className="max-h-36 overflow-y-auto space-y-1.5 text-[12.5px]">
        {transcriptLines.length === 0 && !streamingBotLine ? (
          <div className="text-[var(--rok-text-muted)] py-3 text-center">
            {bi('尚未转录到任何语音', 'No speech transcribed yet', lang)}
          </div>
        ) : (
          <>
            {transcriptLines.map((line) => (
              <div key={line.id} className={`flex gap-1.5 ${line.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`px-2.5 py-1.5 rounded-[12px] max-w-[88%] whitespace-pre-wrap break-words ${
                    line.role === 'user'
                      ? 'bg-[var(--rok-user-bubble)] text-[var(--rok-user-bubble-text)]'
                      : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]'
                  }`}
                >
                  <span className="font-semibold mr-1">
                    {line.role === 'user' ? bi('你', 'You', lang) : agent.name}:
                  </span>
                  {line.text}
                </div>
              </div>
            ))}
            {streamingBotLine && (
              <div className="flex gap-1.5 justify-start">
                <div className="px-2.5 py-1.5 rounded-[12px] max-w-[88%] whitespace-pre-wrap break-words bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)]">
                  <span className="font-semibold mr-1">{agent.name}:</span>
                  {streamingBotLine}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {includeReplyForm && renderReplyForm()}
    </div>
  );

  const toggleMicMute = () => {
    const next = !muted;
    setMuted(next);
    if (next) {
      vadRef.current?.reset();
    }
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !next;
    });
  };

  const hasConversation = transcriptLines.length > 0 || Boolean(streamingBotLine);
  const isCompactHero = hasConversation || gearOpen;

  const isOrbActive =
    phase === 'live' &&
    (activity === 'agent-speaking' || activity === 'caller-speaking' || activity === 'agent-thinking');
  const ringScale = Math.min(1.24, Math.max(0.96, 0.96 + audioLevel * 0.28));

  if (minimized) {
    return (
      <div
        data-testid="voice-call-overlay"
        className="pointer-events-none absolute top-[10px] left-0 right-0 z-30 flex justify-center px-3 sm:px-5"
      >
        <div
          data-testid="voice-call-island"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          className="rok-titlebar-no-drag pointer-events-auto rok-spring-sheet rok-pop-glass w-full sm:w-auto sm:min-w-[360px] max-w-[460px] rounded-[28px] shadow-[0_14px_38px_rgba(0,0,0,0.14),0_2px_8px_rgba(0,0,0,0.06)] text-[var(--rok-text-primary)] overflow-hidden"
        >
          <div data-testid="voice-call-card" className="px-3.5 py-2 flex items-center gap-3">
            <RokBotLivingAvatar
              id={agent.id}
              name={agent.name}
              avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
              avatarShape={(agent as { avatarShape?: string }).avatarShape}
              avatarColor={(agent as { avatarColor?: string }).avatarColor}
              avatarUrl={agent.avatarUrl}
              avatarDataUrl={agent.avatarDataUrl}
              avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
              size={34}
              thinking={phase === 'live'}
            />

            <div className="flex-1 min-w-0 space-y-1">
              <ThinActivityTrack phase={phase} activity={activity} level={audioLevel} muted={muted} />
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--rok-text-secondary)]">
                <span data-testid="voice-call-timer" className="font-mono tabular-nums font-medium">
                  {formatCallDuration(elapsedSec)}
                </span>
                <span className="text-[var(--rok-text-muted)]">·</span>
                <span className="truncate">{statusText}</span>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {agents.filter((a) => !a.isGroup && a.id !== agent.id).length > 0 && (
                <button
                  type="button"
                  data-testid="voice-transfer-btn"
                  aria-pressed={transferOpen}
                  onClick={() => {
                    setTransferOpen((v) => !v);
                    setGearOpen(false);
                    setCaptionsOpen(false);
                  }}
                  aria-label={bi('转接通话', 'Transfer call', lang)}
                  title={bi('转接通话 (transfer_the_call)', 'Transfer call', lang)}
                  className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer ${
                    transferOpen
                      ? 'bg-[var(--rok-text-primary)] text-[var(--rok-bg-card)]'
                      : 'bg-[var(--rok-bg-surface-2)]/90 border border-[var(--rok-border-subtle)]/70 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                  }`}
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                data-testid="voice-call-settings-btn"
                aria-pressed={gearOpen}
                onClick={() => {
                  setGearOpen((g) => !g);
                  setCaptionsOpen(false);
                }}
                aria-label={bi('通话设置', 'Call settings', lang)}
                title={bi('通话设置', 'Call settings', lang)}
                className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer ${
                  gearOpen
                    ? 'bg-[var(--rok-text-primary)] text-[var(--rok-bg-card)]'
                    : 'bg-[var(--rok-bg-surface-2)]/90 border border-[var(--rok-border-subtle)]/70 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                <Settings className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                data-testid="voice-call-transcript-btn"
                aria-pressed={captionsOpen}
                onClick={() => {
                  setCaptionsOpen((c) => !c);
                  setGearOpen(false);
                }}
                aria-label={bi('实时字幕与消息', 'Live transcript & messages', lang)}
                title={bi('实时字幕与消息', 'Live transcript & messages', lang)}
                className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer ${
                  captionsOpen
                    ? 'bg-[var(--rok-text-primary)] text-[var(--rok-bg-card)]'
                    : 'bg-[var(--rok-bg-surface-2)]/90 border border-[var(--rok-border-subtle)]/70 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                <MessageSquareText className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                data-testid="voice-call-mute-btn"
                aria-pressed={muted}
                onClick={toggleMicMute}
                aria-label={muted ? bi('取消静音', 'Unmute', lang) : bi('静音', 'Mute', lang)}
                title={muted ? bi('取消静音', 'Unmute', lang) : bi('静音', 'Mute', lang)}
                className={`w-8 h-8 rounded-full flex items-center justify-center transition cursor-pointer ${
                  muted
                    ? 'bg-[var(--rok-danger)]/15 border border-[var(--rok-danger)]/30 text-[var(--rok-danger)]'
                    : 'bg-[var(--rok-bg-surface-2)]/90 border border-[var(--rok-border-subtle)]/70 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                {muted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
              </button>

              <button
                type="button"
                data-testid="voice-call-expand-btn"
                onClick={() => setMinimized(false)}
                aria-label={bi('展开通话弹窗', 'Expand call modal', lang)}
                title={bi('展开通话弹窗', 'Expand call modal', lang)}
                className="w-8 h-8 rounded-full bg-[var(--rok-bg-surface-2)]/90 border border-[var(--rok-border-subtle)]/70 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] flex items-center justify-center transition cursor-pointer"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                data-testid="voice-call-end-btn"
                onClick={endCall}
                aria-label={bi('挂断', 'End call', lang)}
                title={bi('挂断', 'End call', lang)}
                className="w-8 h-8 rounded-full bg-[#EF4444] text-white flex items-center justify-center shadow-sm hover:opacity-90 transition cursor-pointer"
              >
                <PhoneOff className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {renderMicPermissionBanner()}

          {transferOpen && (
            <div
              data-testid="voice-transfer-popover"
              className="rok-pop-spring mx-3 mb-2.5 p-2.5 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] space-y-1.5"
            >
              <div className="text-[11.5px] font-semibold text-[var(--rok-text-muted)]">
                {bi('转接语音通话至另一位 Bot', 'Transfer call to another Bot', lang)}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {agents
                  .filter((a) => !a.isGroup && a.id !== agent.id)
                  .map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      data-testid={`voice-transfer-target-${target.id}`}
                      disabled={transferring}
                      onClick={() => void handleTransferCall(target.id)}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11.5px] font-medium cursor-pointer"
                    >
                      {target.name}
                    </button>
                  ))}
              </div>
            </div>
          )}

          {(phase === 'failed' || voiceError) && (
            <div className="px-4 py-2 border-t border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 text-[12px]">
              <span className="text-[var(--rok-danger)] font-medium truncate">
                {voiceError || bi('语音连接已断开', 'Voice call disconnected', lang)}
              </span>
              {phase === 'failed' && (
                <button
                  type="button"
                  onClick={() => {
                    retryConnectRef.current?.();
                  }}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-blue-accent)] text-white inline-flex items-center gap-1 text-[11.5px] font-medium cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3 h-3" />
                  {bi('重连', 'Reconnect', lang)}
                </button>
              )}
            </div>
          )}

          {gearOpen && (
            <div className="px-4 pt-3 pb-3.5 border-t border-[var(--rok-border-subtle)]">
              {renderSettingsBody(true)}
            </div>
          )}

          {captionsOpen && (
            <div className="px-4 pt-2.5 pb-3 border-t border-[var(--rok-border-subtle)]">
              {renderTranscriptBody(true)}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="voice-call-overlay"
      className="pointer-events-none absolute top-[52px] left-0 right-0 z-[60] flex justify-center px-3 sm:px-5"
    >
      <div
        data-testid="voice-call-popup-modal"
        role="dialog"
        aria-label={bi(`${agent.name} 语音通话`, `Voice call with ${agent.name}`, lang)}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        className="rok-titlebar-no-drag pointer-events-auto rok-spring-sheet rok-pop-glass w-full max-w-[392px] max-h-[min(580px,calc(100vh-88px))] flex flex-col rounded-[30px] shadow-[0_22px_60px_rgba(0,0,0,0.22),0_4px_14px_rgba(0,0,0,0.08)] text-[var(--rok-text-primary)] overflow-hidden"
      >
        <div data-testid="voice-call-card" className="flex flex-col min-h-0 flex-1">
          {/* Phone Modal Top Bar: [⌄ 收起] ... [⇄ 转接] [● MM:SS · Status] */}
          <div className="px-4 pt-3 pb-1 flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              data-testid="voice-call-minimize-btn"
              onClick={() => setMinimized(true)}
              aria-label={bi('收起为悬浮条', 'Minimize to floating island', lang)}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              className="rok-titlebar-no-drag h-8 pl-2.5 pr-3 rounded-full bg-[var(--rok-bg-surface-2)]/95 border border-[var(--rok-border-subtle)] text-[12px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 transition cursor-pointer shrink-0"
            >
              <ChevronDown className="w-3.5 h-3.5" />
              <span>{bi('收起', 'Minimize', lang)}</span>
            </button>

            <div className="flex items-center gap-1.5">
              {agents.filter((a) => !a.isGroup && a.id !== agent.id).length > 0 && (
                <button
                  type="button"
                  data-testid="voice-transfer-expanded-btn"
                  aria-pressed={transferOpen}
                  onClick={() => {
                    setTransferOpen((v) => !v);
                    setGearOpen(false);
                  }}
                  aria-label={bi('转接通话', 'Transfer call', lang)}
                  title={bi('转接通话', 'Transfer call', lang)}
                  className={`h-7 px-2.5 rounded-full inline-flex items-center gap-1 text-[11.5px] font-medium transition cursor-pointer ${
                    transferOpen
                      ? 'bg-[var(--rok-blue-accent)] text-white'
                      : 'bg-[var(--rok-bg-surface-2)]/85 border border-[var(--rok-border-subtle)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                  }`}
                >
                  <ArrowLeftRight className="w-3 h-3" />
                  <span>{bi('转接', 'Transfer', lang)}</span>
                </button>
              )}
              <div className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)]/85 border border-[var(--rok-border-subtle)] text-[11.5px] flex items-center gap-1.5">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    phase === 'live'
                      ? 'bg-[var(--rok-success)] animate-pulse'
                      : phase === 'failed'
                        ? 'bg-[var(--rok-danger)]'
                        : 'bg-amber-500 animate-pulse'
                  }`}
                />
                <span data-testid="voice-call-timer" className="font-mono tabular-nums font-semibold">
                  {formatCallDuration(elapsedSec)}
                </span>
                <span className="text-[var(--rok-text-muted)]">·</span>
                <span className="text-[var(--rok-text-secondary)] truncate max-w-[96px]">{statusText}</span>
              </div>
            </div>
          </div>

          {/* Adaptive Hero: expands when idle, collapses into a slim header strip when conversation appears or settings open */}
          <div
            data-testid="voice-call-hero"
            data-compact={isCompactHero ? 'true' : 'false'}
            className={`shrink-0 transition-all duration-300 ease-out ${
              isCompactHero
                ? 'px-4 py-1.5 flex items-center gap-2.5 border-b border-[var(--rok-border-subtle)]/70'
                : 'px-5 pt-2.5 pb-2 flex flex-col items-center text-center'
            }`}
          >
            <div
              className={`relative flex items-center justify-center shrink-0 transition-all duration-300 ease-out ${
                isCompactHero ? 'w-10 h-10' : 'w-24 h-24'
              }`}
            >
              <span
                aria-hidden="true"
                className={`absolute inset-0 rounded-full border border-[var(--rok-blue-accent)]/25 transition-transform duration-300 ${
                  isOrbActive ? 'rok-acoustic-ring' : 'opacity-45'
                }`}
                style={{ transform: `scale(${ringScale})` }}
              />
              {!isCompactHero && (
                <span
                  aria-hidden="true"
                  className={`absolute inset-2 rounded-full border border-[var(--rok-blue-accent)]/35 transition-transform duration-300 ${
                    isOrbActive ? 'rok-acoustic-ring' : 'opacity-60'
                  }`}
                  style={isOrbActive ? { animationDelay: '0.7s' } : undefined}
                />
              )}
              <span
                aria-hidden="true"
                className={`absolute rounded-full bg-[var(--rok-blue-accent)]/10 blur-md pointer-events-none ${
                  isCompactHero ? 'inset-1' : 'inset-4'
                }`}
              />
              <RokBotLivingAvatar
                id={agent.id}
                name={agent.name}
                avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
                avatarShape={(agent as { avatarShape?: string }).avatarShape}
                avatarColor={(agent as { avatarColor?: string }).avatarColor}
                avatarUrl={agent.avatarUrl}
                avatarDataUrl={agent.avatarDataUrl}
                avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
                size={isCompactHero ? 34 : 64}
                thinking={phase === 'live'}
              />
            </div>

            {isCompactHero ? (
              <>
                <div className="flex-1 min-w-0 flex flex-col items-start gap-0.5">
                  <div className="text-[14px] font-semibold leading-tight tracking-tight truncate max-w-full">
                    {agent.name}
                  </div>
                  <DottedWaveform phase={phase} activity={activity} level={audioLevel} muted={muted} dotCount={12} />
                </div>
                {isAgentRunning && phase === 'live' && (
                  <button
                    type="button"
                    data-testid="voice-cancel-task-btn"
                    disabled={cancellingTask}
                    onClick={handleCancelRunningTask}
                    className="h-6 px-2.5 rounded-full bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] border border-[var(--rok-danger)]/25 inline-flex items-center gap-1 text-[10.5px] font-medium shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <Square className="w-2.5 h-2.5 fill-current" />
                    {bi('取消任务', 'Cancel task', lang)}
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="mt-1 text-[16.5px] font-bold tracking-tight truncate max-w-full">
                  {agent.name}
                </div>
                <div className="mt-1 flex items-center justify-center">
                  <DottedWaveform phase={phase} activity={activity} level={audioLevel} muted={muted} dotCount={16} />
                </div>
              </>
            )}
          </div>

          {renderMicPermissionBanner()}

          {transferOpen && (
            <div
              data-testid="voice-transfer-popover"
              className="rok-pop-spring mx-3 mt-2 mb-1 p-2.5 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] space-y-1.5 shrink-0"
            >
              <div className="text-[11.5px] font-semibold text-[var(--rok-text-muted)]">
                {bi('转接语音通话至另一位 Bot', 'Transfer call to another Bot', lang)}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {agents
                  .filter((a) => !a.isGroup && a.id !== agent.id)
                  .map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      data-testid={`voice-transfer-target-${target.id}`}
                      disabled={transferring}
                      onClick={() => void handleTransferCall(target.id)}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11.5px] font-medium cursor-pointer"
                    >
                      {target.name}
                    </button>
                  ))}
              </div>
            </div>
          )}

          {micFault && micStatus !== 'denied' && (
            <div
              data-testid="voice-mic-fault-banner"
              className="mx-3.5 mt-1.5 mb-1 px-3 py-2 rounded-[12px] bg-amber-500/10 border border-amber-500/25 flex items-center justify-between gap-2 text-[11.5px] shrink-0"
            >
              <div className="min-w-0">
                <div className="font-medium text-amber-600 dark:text-amber-400 truncate">
                  {describeMicFault(micFault, lang).title}
                </div>
                <div className="text-[10.5px] text-[var(--rok-text-muted)] line-clamp-2">
                  {describeMicFault(micFault, lang).hint}
                </div>
              </div>
              <button
                type="button"
                data-testid="voice-mic-retry-btn"
                onClick={() => {
                  setMicFault(null);
                  void startMicRef.current?.();
                }}
                className="h-6 px-2.5 rounded-full bg-amber-500 text-white text-[10.5px] font-medium shrink-0 cursor-pointer"
              >
                {bi('重试', 'Retry', lang)}
              </button>
            </div>
          )}

          {isAgentRunning && phase === 'live' && !isCompactHero && (
            <div className="mx-3.5 mb-1.5 px-3 py-1.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/85 border border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 text-[11.5px] shrink-0">
              <span className="text-[var(--rok-text-secondary)] truncate">
                {bi('Bot 正在执行后台任务…', 'Bot has an active task…', lang)}
              </span>
              <button
                type="button"
                data-testid="voice-cancel-task-btn"
                disabled={cancellingTask}
                onClick={handleCancelRunningTask}
                className="h-6 px-2.5 rounded-full bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] border border-[var(--rok-danger)]/25 inline-flex items-center gap-1 text-[10.5px] font-medium shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                {bi('取消任务', 'Cancel task', lang)}
              </button>
            </div>
          )}

          {(phase === 'failed' || voiceError) && (
            <div
              data-testid="voice-call-error-banner"
              className="mx-3.5 mb-1.5 px-3.5 py-2 rounded-[14px] bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/25 flex items-center justify-between gap-2 text-[12px] shrink-0"
            >
              <span className="text-[var(--rok-danger)] font-medium line-clamp-2">
                {voiceError || bi('语音连接已断开', 'Voice call disconnected', lang)}
              </span>
              {phase === 'failed' && (
                <button
                  type="button"
                  onClick={() => {
                    retryConnectRef.current?.();
                  }}
                  className="h-7 px-2.5 rounded-full bg-[var(--rok-blue-accent)] text-white inline-flex items-center gap-1 text-[11.5px] font-medium cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3 h-3" />
                  {bi('重连', 'Reconnect', lang)}
                </button>
              )}
            </div>
          )}

          {/* Direct Inline Live Conversation Area (no separate transcript drawer toggle needed) */}
          {hasConversation && !gearOpen ? (
            <div
              data-testid="voice-call-transcript-panel"
              className="flex-1 min-h-0 flex flex-col"
            >
              <div
                ref={transcriptScrollRef}
                data-testid="voice-call-rolling-caption"
                className="flex-1 min-h-[168px] max-h-[280px] overflow-y-auto px-3.5 py-2 space-y-2"
              >
                {transcriptLines.map((line) => (
                  <div
                    key={line.id}
                    className={`flex ${line.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`px-3 py-1.5 text-[13px] leading-[1.45] whitespace-pre-wrap break-words ${
                        line.role === 'user'
                          ? 'max-w-[85%] rounded-[16px] rounded-br-[5px] bg-[var(--rok-user-bubble)] text-[var(--rok-user-bubble-text)]'
                          : 'max-w-[88%] rounded-[16px] rounded-bl-[5px] bg-[var(--rok-bg-surface-2)]/90 text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {line.text}
                    </div>
                  </div>
                ))}
                {streamingBotLine && (
                  <div className="flex justify-start">
                    <div className="max-w-[88%] rounded-[16px] rounded-bl-[5px] bg-[var(--rok-bg-surface-2)]/90 text-[var(--rok-text-primary)] px-3 py-1.5 text-[13px] leading-[1.45] whitespace-pre-wrap break-words">
                      {streamingBotLine}
                      <span
                        aria-hidden="true"
                        className="inline-block w-1.5 h-1.5 ml-1.5 rounded-full bg-[var(--rok-blue-accent)] animate-pulse align-middle"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : !gearOpen ? (
            <div
              data-testid="voice-call-rolling-caption"
              className="px-4 py-1.5 text-[12px] text-[var(--rok-text-muted)] text-center shrink-0"
            >
              {bi('实时语音字幕将显示在这里', 'Live voice captions appear here', lang)}
            </div>
          ) : null}

          {gearOpen && (
            <div className="px-4 py-3 border-b border-[var(--rok-border-subtle)] max-h-[230px] overflow-y-auto bg-[var(--rok-bg-card)]/60 shrink-0">
              {renderSettingsBody(false)}
            </div>
          )}

          {/* Reply Input + Manual Commit */}
          <div className="px-3.5 pt-1 pb-2.5 space-y-2 shrink-0">
            {vadPacing === 'manual' && phase === 'live' && !muted && (
              <button
                type="button"
                data-testid="voice-manual-commit-btn"
                onClick={handleManualCommit}
                className="w-full h-9 rounded-full bg-[var(--rok-blue-accent)] text-white text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 shadow-sm hover:opacity-90 transition cursor-pointer active:scale-[0.98]"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{bi('说完发送', 'Done speaking', lang)}</span>
              </button>
            )}

            {renderReplyForm()}
          </div>

          {/* Bottom 5-Control Phone Call Dock: [🎤] [🔊] [👁️] [⚙️] [🔴 📞 挂断] */}
          <div className="px-3.5 py-2.5 border-t border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/55 flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              data-testid="voice-call-mute-btn"
              aria-pressed={muted}
              onClick={toggleMicMute}
              aria-label={muted ? bi('取消静音', 'Unmute', lang) : bi('静音', 'Mute', lang)}
              title={muted ? bi('取消静音', 'Unmute', lang) : bi('静音', 'Mute', lang)}
              className={`w-10 h-10 rounded-full flex items-center justify-center transition cursor-pointer active:scale-95 ${
                muted
                  ? 'bg-[var(--rok-danger)]/15 border border-[var(--rok-danger)]/35 text-[var(--rok-danger)]'
                  : 'bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)]/60'
              }`}
            >
              {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>

            <button
              type="button"
              data-testid="voice-call-speaker-btn"
              aria-pressed={speakerMuted}
              onClick={() => setSpeakerMuted((s) => !s)}
              aria-label={speakerMuted ? bi('开启扬声器', 'Unmute speaker', lang) : bi('扬声器', 'Speaker', lang)}
              title={speakerMuted ? bi('开启扬声器', 'Unmute speaker', lang) : bi('扬声器', 'Speaker', lang)}
              className={`w-10 h-10 rounded-full flex items-center justify-center transition cursor-pointer active:scale-95 ${
                speakerMuted
                  ? 'bg-[var(--rok-danger)]/15 border border-[var(--rok-danger)]/35 text-[var(--rok-danger)]'
                  : 'bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)]/60'
              }`}
            >
              {speakerMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>

            <button
              type="button"
              data-testid="voice-call-vision-btn"
              aria-pressed={screenVisionEnabled}
              onClick={() => void toggleScreenVision()}
              aria-label={
                screenVisionEnabled
                  ? bi('关闭实时看屏幕', 'Disable live screen vision', lang)
                  : bi('实时看屏幕', 'Live screen vision', lang)
              }
              title={
                screenVisionEnabled
                  ? bi('关闭实时看屏幕（同时清空本通画面记忆）', 'Disable live screen vision (clears call screen memory)', lang)
                  : bi('开启实时看屏幕（支持持续观看与回溯）', 'Enable live screen vision (continuous watch-along & recall)', lang)
              }
              className={`w-10 h-10 rounded-full flex items-center justify-center transition cursor-pointer active:scale-95 ${
                screenVisionEnabled
                  ? 'bg-[var(--rok-blue-accent)] text-white'
                  : 'bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)]/60'
              }`}
            >
              {screenVisionEnabled ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
            </button>

            <button
              type="button"
              data-testid="voice-call-settings-btn"
              aria-pressed={gearOpen}
              onClick={() => {
                setGearOpen((g) => !g);
                setTransferOpen(false);
              }}
              aria-label={bi('通话设置', 'Call settings', lang)}
              title={bi('通话设置', 'Call settings', lang)}
              className={`w-10 h-10 rounded-full flex items-center justify-center transition cursor-pointer active:scale-95 ${
                gearOpen
                  ? 'bg-[var(--rok-text-primary)] text-[var(--rok-bg-card)]'
                  : 'bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)]/60'
              }`}
            >
              <Settings className="w-4 h-4" />
            </button>

            <button
              type="button"
              data-testid="voice-call-end-btn"
              onClick={endCall}
              aria-label={bi('挂断', 'End call', lang)}
              title={bi('挂断', 'End call', lang)}
              className="h-10 px-4 rounded-full bg-[#EF4444] text-white inline-flex items-center justify-center gap-1.5 text-[13px] font-semibold shadow-sm hover:opacity-90 transition cursor-pointer active:scale-95"
            >
              <PhoneOff className="w-4 h-4" />
              <span>{bi('挂断', 'End', lang)}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
