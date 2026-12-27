import { SoftwareMicAgc, isMicPermissionDeniedError } from './voice-audio';

export type MicSensitivityPreset = 'auto' | 'high' | 'normal';

export interface MicPreferences {
  deviceId: string;
  inputGain: number;
  autoBoost: boolean;
  sensitivity: MicSensitivityPreset;
  dictationNoiseSuppression: boolean;
  callEchoCancellation: boolean;
}

export interface AudioInputDeviceOption {
  deviceId: string;
  label: string;
  groupId: string;
  isDefault: boolean;
  isCommunications: boolean;
}

export interface MicVadThresholdProfile {
  clientSpeechThreshold: number;
  clientSilenceThreshold: number;
  hostSpeechThreshold: number;
  hostSilenceThreshold: number;
  agcTargetRms: number;
  agcMaxGain: number;
}

export const MIC_PREF_STORAGE_KEY = 'rb:micPref:v1';
export const MIC_PREF_CHANGE_EVENT = 'rokbot:mic-pref-changed';

export const DEFAULT_MIC_PREFERENCES: MicPreferences = {
  deviceId: '',
  inputGain: 1.0,
  autoBoost: true,
  sensitivity: 'auto',
  dictationNoiseSuppression: false,
  callEchoCancellation: true,
};

function clampInputGain(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MIC_PREFERENCES.inputGain;
  return Math.round(Math.max(0.5, Math.min(4.0, n)) * 100) / 100;
}

function resolveSensitivity(raw: unknown): MicSensitivityPreset {
  return raw === 'auto' || raw === 'high' || raw === 'normal'
    ? raw
    : DEFAULT_MIC_PREFERENCES.sensitivity;
}

export function normalizeMicPreferences(raw: unknown): MicPreferences {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_MIC_PREFERENCES };
  }
  const obj = raw as Partial<MicPreferences>;
  return {
    deviceId: typeof obj.deviceId === 'string' ? obj.deviceId : DEFAULT_MIC_PREFERENCES.deviceId,
    inputGain: clampInputGain(obj.inputGain),
    autoBoost: typeof obj.autoBoost === 'boolean' ? obj.autoBoost : DEFAULT_MIC_PREFERENCES.autoBoost,
    sensitivity: resolveSensitivity(obj.sensitivity),
    dictationNoiseSuppression:
      typeof obj.dictationNoiseSuppression === 'boolean'
        ? obj.dictationNoiseSuppression
        : DEFAULT_MIC_PREFERENCES.dictationNoiseSuppression,
    callEchoCancellation:
      typeof obj.callEchoCancellation === 'boolean'
        ? obj.callEchoCancellation
        : DEFAULT_MIC_PREFERENCES.callEchoCancellation,
  };
}

export function readMicPreferences(): MicPreferences {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_MIC_PREFERENCES };
    const raw = localStorage.getItem(MIC_PREF_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MIC_PREFERENCES };
    return normalizeMicPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MIC_PREFERENCES };
  }
}

export function writeMicPreferences(patch: Partial<MicPreferences>): MicPreferences {
  const next = normalizeMicPreferences({ ...readMicPreferences(), ...patch });
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MIC_PREF_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage errors
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent<MicPreferences>(MIC_PREF_CHANGE_EVENT, { detail: next }));
    }
  } catch {
    // ignore event dispatch errors
  }
  return next;
}

export function subscribeMicPreferences(listener: (pref: MicPreferences) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<MicPreferences>).detail;
    listener(detail ? normalizeMicPreferences(detail) : readMicPreferences());
  };
  window.addEventListener(MIC_PREF_CHANGE_EVENT, handler);
  return () => {
    window.removeEventListener(MIC_PREF_CHANGE_EVENT, handler);
  };
}

export function getVadThresholdsForSensitivity(
  sensitivity: MicSensitivityPreset,
): MicVadThresholdProfile {
  switch (sensitivity) {
    case 'high':
      return {
        clientSpeechThreshold: 0.01,
        clientSilenceThreshold: 0.006,
        hostSpeechThreshold: 0.009,
        hostSilenceThreshold: 0.0055,
        agcTargetRms: 0.14,
        agcMaxGain: 12.0,
      };
    case 'normal':
      return {
        clientSpeechThreshold: 0.022,
        clientSilenceThreshold: 0.014,
        hostSpeechThreshold: 0.015,
        hostSilenceThreshold: 0.01,
        agcTargetRms: 0.09,
        agcMaxGain: 4.0,
      };
    case 'auto':
    default:
      return {
        clientSpeechThreshold: 0.015,
        clientSilenceThreshold: 0.009,
        hostSpeechThreshold: 0.012,
        hostSilenceThreshold: 0.008,
        agcTargetRms: 0.1,
        agcMaxGain: 8.0,
      };
  }
}

export function buildMicAudioConstraints(
  mode: 'dictation' | 'voice-call',
  pref: MicPreferences,
  includeDeviceId = true,
): MediaTrackConstraints {
  const base: MediaTrackConstraints =
    mode === 'dictation'
      ? {
          echoCancellation: false,
          noiseSuppression: pref.dictationNoiseSuppression,
          autoGainControl: true,
          channelCount: { ideal: 1 },
        }
      : {
          echoCancellation: pref.callEchoCancellation,
          noiseSuppression: pref.callEchoCancellation,
          autoGainControl: true,
          channelCount: { ideal: 1 },
        };

  if (includeDeviceId && pref.deviceId) {
    base.deviceId = { exact: pref.deviceId };
  }
  return base;
}

export async function acquireMicStream(
  mode: 'dictation' | 'voice-call',
  pref?: MicPreferences,
): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw Object.assign(new Error('Microphone API unavailable'), { name: 'NotFoundError' });
  }
  const p = pref ?? readMicPreferences();
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: buildMicAudioConstraints(mode, p, true),
    });
  } catch (err) {
    if (isMicPermissionDeniedError(err)) throw err;
    if (p.deviceId) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: buildMicAudioConstraints(mode, p, false),
        });
      } catch (fallbackErr) {
        if (isMicPermissionDeniedError(fallbackErr)) throw fallbackErr;
      }
    }
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  }
}

export async function listAudioInputDevices(): Promise<AudioInputDeviceOption[]> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.enumerateDevices !== 'function'
  ) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const seen = new Set<string>();
    const out: AudioInputDeviceOption[] = [];
    for (const d of devices) {
      if (d.kind !== 'audioinput') continue;
      const id = typeof d.deviceId === 'string' ? d.deviceId : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const isDefault = id === 'default';
      const isCommunications = id === 'communications';
      out.push({
        deviceId: id,
        label: (d.label || '').trim(),
        groupId: typeof d.groupId === 'string' ? d.groupId : '',
        isDefault,
        isCommunications,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export interface BoostedDictationStreamResult {
  stream: MediaStream;
  analyser: AnalyserNode | null;
  cleanup: () => void;
  isPausedRef: { current: boolean };
}

/**
 * Builds a software-boosted MediaStream for dictation recording.
 * Measures AGC on a PRE-gain analyser node to avoid feedback loops, and exposes
 * the POST-gain analyser for waveform metering. Falls back safely in mocked/jsdom envs.
 */
export function createBoostedDictationRecorderStream(
  rawStream: MediaStream,
  pref: MicPreferences,
): BoostedDictationStreamResult {
  const isPausedRef = { current: false };
  const AudioCtx =
    typeof window !== 'undefined'
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioCtx) {
    return {
      stream: rawStream,
      analyser: null,
      cleanup: () => undefined,
      isPausedRef,
    };
  }

  let audioCtx: AudioContext | null = null;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let destStream: MediaStream | null = null;
  const nodesToDisconnect: Array<{ disconnect?: () => void }> = [];

  try {
    audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      void audioCtx.resume().catch(() => undefined);
    }
    const source = audioCtx.createMediaStreamSource(rawStream);
    nodesToDisconnect.push(source);

    const canBuildBoostChain =
      typeof audioCtx.createMediaStreamDestination === 'function' &&
      typeof audioCtx.createGain === 'function' &&
      typeof audioCtx.createAnalyser === 'function';

    if (!canBuildBoostChain) {
      let fallbackAnalyser: AnalyserNode | null = null;
      if (typeof audioCtx.createAnalyser === 'function') {
        fallbackAnalyser = audioCtx.createAnalyser();
        fallbackAnalyser.fftSize = 64;
        source.connect(fallbackAnalyser);
        nodesToDisconnect.push(fallbackAnalyser);
      }
      const ctxToClose = audioCtx;
      return {
        stream: rawStream,
        analyser: fallbackAnalyser,
        isPausedRef,
        cleanup: () => {
          for (const n of nodesToDisconnect) {
            try {
              n.disconnect?.();
            } catch {
              // ignore
            }
          }
          void ctxToClose.close?.().catch(() => undefined);
        },
      };
    }

    let tail: AudioNode = source;
    if (typeof audioCtx.createBiquadFilter === 'function') {
      const highpass = audioCtx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 80;
      tail.connect(highpass);
      nodesToDisconnect.push(highpass);
      tail = highpass;
    }

    const preAnalyser = audioCtx.createAnalyser();
    preAnalyser.fftSize = 512;
    tail.connect(preAnalyser);
    nodesToDisconnect.push(preAnalyser);

    const gainNode = audioCtx.createGain();
    const agc = new SoftwareMicAgc({
      enabled: pref.autoBoost,
      manualGain: pref.inputGain,
      targetRms: 0.11,
      maxGain: 6.5,
    });
    const initialGain = pref.autoBoost ? pref.inputGain : pref.inputGain;
    gainNode.gain.value = initialGain;
    preAnalyser.connect(gainNode);
    nodesToDisconnect.push(gainNode);

    let postTail: AudioNode = gainNode;
    if (typeof audioCtx.createDynamicsCompressor === 'function') {
      const comp = audioCtx.createDynamicsCompressor();
      comp.threshold.value = -6;
      comp.knee.value = 6;
      comp.ratio.value = 12;
      comp.attack.value = 0.003;
      comp.release.value = 0.15;
      postTail.connect(comp);
      nodesToDisconnect.push(comp);
      postTail = comp;
    }

    const postAnalyser = audioCtx.createAnalyser();
    postAnalyser.fftSize = 64;
    postTail.connect(postAnalyser);
    nodesToDisconnect.push(postAnalyser);

    const dest = audioCtx.createMediaStreamDestination();
    postAnalyser.connect(dest);
    nodesToDisconnect.push(dest);
    destStream = dest.stream;

    const floatBuf =
      typeof preAnalyser.getFloatTimeDomainData === 'function'
        ? new Float32Array(preAnalyser.fftSize || 512)
        : null;
    const byteBuf =
      !floatBuf && typeof preAnalyser.getByteTimeDomainData === 'function'
        ? new Uint8Array(preAnalyser.fftSize || 512)
        : null;

    if (floatBuf || byteBuf) {
      timerId = setInterval(() => {
        if (isPausedRef.current || !audioCtx || audioCtx.state === 'closed') return;
        let sumSq = 0;
        let peak = 0;
        let sampleCount = 0;
        if (floatBuf) {
          preAnalyser.getFloatTimeDomainData(floatBuf);
          sampleCount = floatBuf.length;
          for (let i = 0; i < sampleCount; i += 1) {
            const s = floatBuf[i] ?? 0;
            sumSq += s * s;
            const abs = Math.abs(s);
            if (abs > peak) peak = abs;
          }
        } else if (byteBuf) {
          preAnalyser.getByteTimeDomainData(byteBuf);
          sampleCount = byteBuf.length;
          for (let i = 0; i < sampleCount; i += 1) {
            const s = ((byteBuf[i] ?? 128) - 128) / 128;
            sumSq += s * s;
            const abs = Math.abs(s);
            if (abs > peak) peak = abs;
          }
        }
        const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
        const nextGain = agc.computeGain(rms, peak);
        if (typeof gainNode.gain.setTargetAtTime === 'function') {
          gainNode.gain.setTargetAtTime(nextGain, audioCtx.currentTime || 0, 0.05);
        } else {
          gainNode.gain.value = nextGain;
        }
      }, 50);
    }

    const ctxToClose = audioCtx;
    const streamToStop = destStream;
    let cleaned = false;
    return {
      stream: destStream,
      analyser: postAnalyser,
      isPausedRef,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        if (timerId !== null) {
          clearInterval(timerId);
          timerId = null;
        }
        for (const n of nodesToDisconnect) {
          try {
            n.disconnect?.();
          } catch {
            // ignore
          }
        }
        streamToStop?.getTracks?.().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
        void ctxToClose.close?.().catch(() => undefined);
      },
    };
  } catch {
    if (timerId !== null) clearInterval(timerId);
    if (audioCtx) void audioCtx.close?.().catch(() => undefined);
    return {
      stream: rawStream,
      analyser: null,
      cleanup: () => undefined,
      isPausedRef,
    };
  }
}
