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

/**
 * Downmixes multi-channel Float32 microphone input to mono without attenuating
 * single-channel USB interfaces (mic only on ch1/ch0) or cancelling inverted-phase arrays.
 */
export function mixInputChannelsToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) {
    const ch0 = channels[0]!;
    const out = new Float32Array(ch0.length);
    out.set(ch0);
    return out;
  }

  const activeChannels = channels.filter((ch) => ch && ch.length > 0);
  if (activeChannels.length === 0) return new Float32Array(0);
  if (activeChannels.length === 1) {
    const only = activeChannels[0]!;
    const out = new Float32Array(only.length);
    out.set(only);
    return out;
  }

  const length = activeChannels[0]!.length;
  let bestIdx = 0;
  let bestEnergy = -1;
  let secondEnergy = -1;
  const energies: number[] = new Array(activeChannels.length);

  for (let c = 0; c < activeChannels.length; c += 1) {
    const ch = activeChannels[c]!;
    const chLen = Math.min(length, ch.length);
    let sumSq = 0;
    for (let i = 0; i < chLen; i += 1) {
      const s = ch[i] ?? 0;
      sumSq += s * s;
    }
    energies[c] = sumSq;
    if (sumSq > bestEnergy) {
      secondEnergy = bestEnergy;
      bestEnergy = sumSq;
      bestIdx = c;
    } else if (sumSq > secondEnergy) {
      secondEnergy = sumSq;
    }
  }

  if (bestEnergy <= 0) {
    return new Float32Array(length);
  }

  // Single dominant channel (e.g. 2-ch USB interface with mic only on channel 1 or 0)
  if (secondEnergy <= 0 || bestEnergy > secondEnergy * 4) {
    const best = activeChannels[bestIdx]!;
    const out = new Float32Array(length);
    out.set(best.length === length ? best : best.subarray(0, length));
    return out;
  }

  // Guard against inverted-phase dual-mic arrays cancelling out when averaged
  if (activeChannels.length === 2) {
    const ch0 = activeChannels[0]!;
    const ch1 = activeChannels[1]!;
    const chLen = Math.min(length, ch0.length, ch1.length);
    let dot = 0;
    for (let i = 0; i < chLen; i += 1) {
      dot += (ch0[i] ?? 0) * (ch1[i] ?? 0);
    }
    const denom = Math.sqrt((energies[0] ?? 0) * (energies[1] ?? 0));
    if (denom > 0 && dot < -0.5 * denom) {
      const best = activeChannels[bestIdx]!;
      const out = new Float32Array(length);
      out.set(best.length === length ? best : best.subarray(0, length));
      return out;
    }
  }

  const out = new Float32Array(length);
  const invCount = 1 / activeChannels.length;
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (let c = 0; c < activeChannels.length; c += 1) {
      sum += activeChannels[c]![i] ?? 0;
    }
    out[i] = sum * invCount;
  }
  return out;
}

export interface SoftwareMicAgcOptions {
  enabled?: boolean;
  manualGain?: number;
  targetRms?: number;
  maxGain?: number;
  maxOutputNoiseFloor?: number;
}

function clampFinite(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

/**
 * Noise-floor-aware software microphone AGC with fast speech attack, smooth release,
 * echo-freeze mode, and soft peak limiting to prevent clipping.
 */
export class SoftwareMicAgc {
  enabled: boolean;
  manualGain: number;
  targetRms: number;
  maxGain: number;
  maxOutputNoiseFloor: number;

  private noiseFloorRms = 0.0012;
  private agcGain = 1.0;

  constructor(opts: SoftwareMicAgcOptions = {}) {
    this.enabled = opts.enabled ?? true;
    this.manualGain = clampFinite(opts.manualGain, 0.5, 4.0, 1.0);
    this.targetRms = clampFinite(opts.targetRms, 0.02, 0.35, 0.1);
    this.maxGain = clampFinite(opts.maxGain, 1.0, 20.0, 8.0);
    this.maxOutputNoiseFloor = clampFinite(opts.maxOutputNoiseFloor, 0.001, 0.03, 0.0055);
  }

  get currentGain(): number {
    return this.agcGain * this.manualGain;
  }

  get currentNoiseFloor(): number {
    return this.noiseFloorRms;
  }

  updateConfig(opts: SoftwareMicAgcOptions): void {
    if (typeof opts.enabled === 'boolean') this.enabled = opts.enabled;
    if (opts.manualGain !== undefined) this.manualGain = clampFinite(opts.manualGain, 0.5, 4.0, this.manualGain);
    if (opts.targetRms !== undefined) this.targetRms = clampFinite(opts.targetRms, 0.02, 0.35, this.targetRms);
    if (opts.maxGain !== undefined) this.maxGain = clampFinite(opts.maxGain, 1.0, 20.0, this.maxGain);
    if (opts.maxOutputNoiseFloor !== undefined) {
      this.maxOutputNoiseFloor = clampFinite(opts.maxOutputNoiseFloor, 0.001, 0.03, this.maxOutputNoiseFloor);
    }
  }

  computeGain(rawRms: number, rawPeak: number, opts?: { freezeAdaptation?: boolean }): number {
    const freezeAdaptation = opts?.freezeAdaptation === true;
    if (this.enabled) {
      if (!freezeAdaptation && rawRms > 0) {
        const isSpeechCandidate = rawRms > Math.max(0.0022, this.noiseFloorRms * 2.2);
        if (!isSpeechCandidate) {
          const alpha = rawRms < this.noiseFloorRms ? 0.08 : 0.015;
          this.noiseFloorRms = Math.max(
            0.0003,
            Math.min(0.015, this.noiseFloorRms + (rawRms - this.noiseFloorRms) * alpha),
          );
          this.agcGain = Math.max(1.0, this.agcGain * 0.999);
        }

        const maxNoiseSafeGain = Math.max(
          1.0,
          Math.min(this.maxGain, this.maxOutputNoiseFloor / Math.max(this.noiseFloorRms, 0.0005)),
        );
        if (isSpeechCandidate) {
          const desired = Math.max(1.0, Math.min(maxNoiseSafeGain, this.targetRms / rawRms));
          if (desired > this.agcGain) {
            this.agcGain += (desired - this.agcGain) * 0.35;
          } else {
            this.agcGain += (desired - this.agcGain) * 0.18;
          }
        }
        this.agcGain = Math.max(1.0, Math.min(maxNoiseSafeGain, this.agcGain));
      }
    } else {
      this.agcGain = 1.0;
    }

    let totalGain = this.agcGain * this.manualGain;
    if (rawPeak > 0 && rawPeak * totalGain > 0.88) {
      const clampedTotal = 0.88 / rawPeak;
      if (this.enabled && this.manualGain > 0) {
        this.agcGain = Math.max(1.0, Math.min(this.agcGain, clampedTotal / this.manualGain));
      }
      totalGain = clampedTotal;
    }
    return totalGain;
  }

  process(input: Float32Array, opts?: { freezeAdaptation?: boolean }): Float32Array {
    if (input.length === 0) return input;
    let sumSq = 0;
    let rawPeak = 0;
    for (let i = 0; i < input.length; i += 1) {
      const s = input[i] ?? 0;
      sumSq += s * s;
      const abs = Math.abs(s);
      if (abs > rawPeak) rawPeak = abs;
    }
    const rawRms = Math.sqrt(sumSq / input.length);
    const gain = this.computeGain(rawRms, rawPeak, opts);
    if (Math.abs(gain - 1.0) < 0.01 && rawPeak <= 0.95) {
      return input;
    }
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const y = (input[i] ?? 0) * gain;
      const absY = Math.abs(y);
      if (absY > 0.9) {
        out[i] = Math.sign(y) * (0.9 + 0.09 * Math.tanh((absY - 0.9) / 0.09));
      } else {
        out[i] = y;
      }
    }
    return out;
  }

  reset(): void {
    this.noiseFloorRms = 0.0012;
    this.agcGain = 1.0;
  }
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
  speechThreshold: number;
  silenceThreshold: number;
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

  updateConfig(opts: {
    enabled?: boolean;
    silenceMs?: number;
    speechThreshold?: number;
    silenceThreshold?: number;
  }): void {
    if (typeof opts.enabled === 'boolean') {
      this.enabled = opts.enabled;
    }
    if (typeof opts.silenceMs === 'number' && Number.isFinite(opts.silenceMs) && opts.silenceMs > 0) {
      this.silenceMs = Math.max(20, Math.round(opts.silenceMs));
    }
    if (
      typeof opts.speechThreshold === 'number' &&
      Number.isFinite(opts.speechThreshold) &&
      opts.speechThreshold > 0
    ) {
      this.speechThreshold = opts.speechThreshold;
    }
    if (
      typeof opts.silenceThreshold === 'number' &&
      Number.isFinite(opts.silenceThreshold) &&
      opts.silenceThreshold > 0
    ) {
      this.silenceThreshold = opts.silenceThreshold;
    }
    if (this.silenceThreshold > this.speechThreshold) {
      this.silenceThreshold = this.speechThreshold;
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
    if (!input || input.length === 0) return true;
    if (input.length === 1) {
      const ch0 = input[0];
      if (ch0 && ch0.length > 0) {
        const copy = new Float32Array(ch0.length);
        copy.set(ch0);
        this.port.postMessage(copy, [copy.buffer]);
      }
      return true;
    }
    const active = [];
    for (let c = 0; c < input.length; c += 1) {
      if (input[c] && input[c].length > 0) active.push(input[c]);
    }
    if (active.length === 0) return true;
    const len = active[0].length;
    if (active.length === 1) {
      const copy = new Float32Array(len);
      copy.set(active[0]);
      this.port.postMessage(copy, [copy.buffer]);
      return true;
    }
    let bestIdx = 0;
    let bestEnergy = -1;
    let secondEnergy = -1;
    const energies = new Array(active.length);
    for (let c = 0; c < active.length; c += 1) {
      const ch = active[c];
      const chLen = Math.min(len, ch.length);
      let sumSq = 0;
      for (let i = 0; i < chLen; i += 1) {
        const s = ch[i] || 0;
        sumSq += s * s;
      }
      energies[c] = sumSq;
      if (sumSq > bestEnergy) {
        secondEnergy = bestEnergy;
        bestEnergy = sumSq;
        bestIdx = c;
      } else if (sumSq > secondEnergy) {
        secondEnergy = sumSq;
      }
    }
    const out = new Float32Array(len);
    if (bestEnergy <= 0) {
      this.port.postMessage(out, [out.buffer]);
      return true;
    }
    if (secondEnergy <= 0 || bestEnergy > secondEnergy * 4) {
      const best = active[bestIdx];
      out.set(best.length === len ? best : best.subarray(0, len));
      this.port.postMessage(out, [out.buffer]);
      return true;
    }
    if (active.length === 2) {
      const ch0 = active[0];
      const ch1 = active[1];
      const chLen = Math.min(len, ch0.length, ch1.length);
      let dot = 0;
      for (let i = 0; i < chLen; i += 1) {
        dot += (ch0[i] || 0) * (ch1[i] || 0);
      }
      const denom = Math.sqrt(energies[0] * energies[1]);
      if (denom > 0 && dot < -0.5 * denom) {
        const best = active[bestIdx];
        out.set(best.length === len ? best : best.subarray(0, len));
        this.port.postMessage(out, [out.buffer]);
        return true;
      }
    }
    const inv = 1 / active.length;
    for (let i = 0; i < len; i += 1) {
      let sum = 0;
      for (let c = 0; c < active.length; c += 1) {
        sum += active[c][i] || 0;
      }
      out[i] = sum * inv;
    }
    this.port.postMessage(out, [out.buffer]);
    return true;
  }
}
registerProcessor('rokbot-pcm-processor', RokBotPcmProcessor);
`;

const loadedWorkletContexts = new WeakSet<AudioContext>();

/**
 * Registers `rokbot-pcm-processor` once per `AudioContext` so switching microphones
 * or retrying capture on the same context does not throw duplicate-processor errors.
 */
export async function ensureVoiceWorkletModule(ctx: AudioContext): Promise<boolean> {
  if (loadedWorkletContexts.has(ctx)) return true;
  if (
    !ctx.audioWorklet ||
    typeof ctx.audioWorklet.addModule !== 'function' ||
    typeof AudioWorkletNode === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  let blobUrl: string | null = null;
  try {
    const blob = new Blob([VOICE_WORKLET_PROCESSOR_SOURCE], {
      type: 'application/javascript',
    });
    blobUrl = URL.createObjectURL(blob);
    await ctx.audioWorklet.addModule(blobUrl);
    loadedWorkletContexts.add(ctx);
    return true;
  } catch {
    return false;
  } finally {
    if (blobUrl) {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    }
  }
}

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
