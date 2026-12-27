export const VOICE_PCM_SAMPLE_RATE = 24000;
export const DEFAULT_VAD_SPEECH_THRESHOLD = 0.022;
export const DEFAULT_VAD_SILENCE_THRESHOLD = 0.014;
export const DEFAULT_VAD_ONSET_MS = 80;
export const DEFAULT_VAD_SILENCE_MS = 1500;

export type VoiceVadPacing = 'fast' | 'normal' | 'long' | 'manual';

export interface VoiceVadPacingOption {
  id: VoiceVadPacing;
  silenceMs: number | null;
  zhLabel: string;
  enLabel: string;
}

export const VOICE_VAD_PACING_OPTIONS: readonly VoiceVadPacingOption[] = [
  { id: 'fast', silenceMs: 900, zhLabel: '快 0.9s', enLabel: 'Fast 0.9s' },
  { id: 'normal', silenceMs: 1500, zhLabel: '标准 1.5s', enLabel: 'Standard 1.5s' },
  { id: 'long', silenceMs: 2400, zhLabel: '长句 2.4s', enLabel: 'Long 2.4s' },
  { id: 'manual', silenceMs: null, zhLabel: '手动发送', enLabel: 'Manual' },
];

export function resolveVoiceVadPacing(raw: unknown): VoiceVadPacing {
  return raw === 'fast' || raw === 'normal' || raw === 'long' || raw === 'manual' ? raw : 'normal';
}

/**
 * Resamples mono Float32 audio from `inputSampleRate` to 24kHz using linear interpolation.
 */
export function resampleFloat32To24kHz(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = VOICE_PCM_SAMPLE_RATE,
): Float32Array {
  if (
    input.length === 0 ||
    !Number.isFinite(inputSampleRate) ||
    inputSampleRate <= 0 ||
    inputSampleRate === targetSampleRate
  ) {
    return input;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < outputLength; i += 1) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = input[idx0] ?? 0;
    const s1 = input[idx1] ?? s0;
    output[i] = s0 + (s1 - s0) * frac;
  }

  return output;
}

/**
 * Converts mono Float32 samples in [-1, 1] into little-endian signed 16-bit PCM bytes.
 */
export function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;]+;base64,/i, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function float32ToPcm16Base64(samples: Float32Array): string {
  return bytesToBase64(float32ToPcm16Bytes(samples));
}

export function pcm16Base64ToFloat32(b64: string): Float32Array {
  const bytes = base64ToBytes(b64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function computePcmRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

export interface ClientSilenceVadOptions {
  speechThreshold?: number;
  silenceThreshold?: number;
  onsetMs?: number;
  silenceMs?: number;
  enabled?: boolean;
  onSpeechStart?: () => void;
  onSilenceCommit?: () => void;
}

/**
 * Client-side energy VAD tracking speech onset (for barge-in) and trailing silence
 * (for automatic `input_audio_buffer.commit` emission).
 */
export class ClientSilenceVad {
  readonly speechThreshold: number;
  readonly silenceThreshold: number;
  readonly onsetMs: number;
  silenceMs: number;
  enabled: boolean;
  private onSpeechStart?: () => void;
  private onSilenceCommit?: () => void;

  speaking = false;
  hasPendingSpeech = false;
  private onsetStartMs: number | null = null;
  private lastSpeechMs = 0;
  private silenceTimerResetPending = false;

  constructor(opts: ClientSilenceVadOptions = {}) {
    this.speechThreshold = opts.speechThreshold ?? DEFAULT_VAD_SPEECH_THRESHOLD;
    this.silenceThreshold = opts.silenceThreshold ?? DEFAULT_VAD_SILENCE_THRESHOLD;
    this.onsetMs = opts.onsetMs ?? DEFAULT_VAD_ONSET_MS;
    this.silenceMs = opts.silenceMs ?? DEFAULT_VAD_SILENCE_MS;
    this.enabled = opts.enabled ?? true;
    this.onSpeechStart = opts.onSpeechStart;
    this.onSilenceCommit = opts.onSilenceCommit;
  }

  updateConfig(opts: { enabled?: boolean; silenceMs?: number }): void {
    if (typeof opts.enabled === 'boolean') {
      this.enabled = opts.enabled;
    }
    if (typeof opts.silenceMs === 'number' && Number.isFinite(opts.silenceMs) && opts.silenceMs > 0) {
      this.silenceMs = Math.max(20, Math.round(opts.silenceMs));
    }
    // Restart any pending silence countdown so switching to a shorter pacing never fires instantly.
    this.silenceTimerResetPending = true;
  }

  processFrame(rms: number, nowMs = Date.now()): void {
    if (this.silenceTimerResetPending) {
      this.lastSpeechMs = nowMs;
      this.silenceTimerResetPending = false;
    }
    if (rms >= this.speechThreshold) {
      this.lastSpeechMs = nowMs;
      if (!this.speaking) {
        if (this.onsetStartMs === null) {
          this.onsetStartMs = nowMs;
        }
        if (nowMs - this.onsetStartMs >= this.onsetMs) {
          this.speaking = true;
          this.hasPendingSpeech = true;
          this.onsetStartMs = null;
          this.onSpeechStart?.();
        }
      }
      return;
    }

    if (rms < this.silenceThreshold) {
      this.onsetStartMs = null;
      if (!this.enabled) {
        // Manual mode: keep tracking speaking for UI/barge-in, but never auto-commit.
        this.lastSpeechMs = nowMs;
        return;
      }
      if (this.speaking && this.hasPendingSpeech && nowMs - this.lastSpeechMs >= this.silenceMs) {
        this.speaking = false;
        this.hasPendingSpeech = false;
        this.lastSpeechMs = 0;
        this.onSilenceCommit?.();
      }
    } else if (this.speaking) {
      // Hysteresis band: keep speech alive while between silence and speech thresholds
      this.lastSpeechMs = nowMs;
    }
  }

  reset(): void {
    this.speaking = false;
    this.hasPendingSpeech = false;
    this.onsetStartMs = null;
    this.lastSpeechMs = 0;
    this.silenceTimerResetPending = false;
  }
}

export const VOICE_WORKLET_PROCESSOR_SOURCE = `
class RokBotPcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs && inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const copy = new Float32Array(input[0].length);
      copy.set(input[0]);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('rokbot-pcm-processor', RokBotPcmProcessor);
`;

export function isMicPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && /permission|denied|not allowed/i.test(err);
  }
  const e = err as { name?: unknown; message?: unknown };
  const name = typeof e.name === 'string' ? e.name : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return true;
  }
  return /permission|denied|not allowed/i.test(message);
}

/**
 * Plays a subtle two-tone Web Audio connect or disconnect chime.
 */
export function playVoiceChime(kind: 'connect' | 'disconnect'): void {
  if (typeof window === 'undefined') return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;

  try {
    const ctx = new AudioCtx();
    if (typeof ctx.createOscillator !== 'function' || typeof ctx.createGain !== 'function') {
      void ctx.close?.().catch(() => undefined);
      return;
    }

    const now = ctx.currentTime || 0;
    const notes = kind === 'connect' ? [523.25, 659.25] : [587.33, 440.0];

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.09);

      gain.gain.setValueAtTime(0.0001, now + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.09 + 0.14);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 0.16);
    });

    setTimeout(() => {
      void ctx.close?.().catch(() => undefined);
    }, 450);
  } catch {
    // Ignore Web Audio failures in headless / autoplay-blocked environments
  }
}
