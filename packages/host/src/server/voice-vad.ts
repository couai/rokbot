import { SAMPLE_RATE } from './voice-synthesis.js';

export const DEFAULT_VAD_SPEECH_THRESHOLD = 0.015;
export const DEFAULT_VAD_SILENCE_THRESHOLD = 0.010;
export const DEFAULT_VAD_ONSET_MS = 120;
export const DEFAULT_VAD_SILENCE_MS = 1500;
export const VAD_FRAME_MS = 20;
export const VAD_FRAME_BYTES = (SAMPLE_RATE * 2 * VAD_FRAME_MS) / 1000; // 960 bytes (480 PCM16 samples)

export interface VoiceVadConfig {
  vadEnabled: boolean;
  speechThreshold: number;
  silenceThreshold: number;
  onsetMs: number;
  silenceMs: number;
}

/** Compute normalized RMS amplitude in [0, 1] for a mono PCM16LE buffer. */
export function computePcm16Rms(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcm.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Trim excess trailing silence from captured barge-in frames while keeping up to
 * 300ms (15 frames @ 20ms) after the last active frame. Falls back to returning
 * all frames unchanged if none exceed the floor so quiet speech still reaches STT.
 */
export function trimTrailingSilenceFrames(frames: Buffer[], silenceThreshold: number): Buffer[] {
  const activeFloor = Math.max(0.002, silenceThreshold * 0.5);
  let lastActiveIdx = -1;
  for (let i = frames.length - 1; i >= 0; i--) {
    if (computePcm16Rms(frames[i]!) >= activeFloor) {
      lastActiveIdx = i;
      break;
    }
  }
  if (lastActiveIdx < 0) return frames;
  return frames.slice(0, Math.min(frames.length, lastActiveIdx + 1 + 15));
}

/**
 * Normalize quiet mono PCM16LE speech buffers before STT so normal-distance
 * Windows WASAPI recordings are not dropped as silence, while leaving loud
 * speech and digital silence untouched.
 */
export function normalizePcm16ForStt(pcm: Buffer): Buffer {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount <= 0) return pcm;

  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcm.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  if (rms < 0.001 || peak < 0.004) return pcm;
  if (rms >= 0.09 || peak >= 0.65) return pcm;

  const gain = Math.min(10.0, 0.11 / rms, 0.85 / peak);
  if (gain <= 1.15) return pcm;

  const out = Buffer.allocUnsafe(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const scaled = Math.round(pcm.readInt16LE(i * 2) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i * 2);
  }
  return out;
}

function normalizeVadThreshold(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallback;
  return raw > 1 ? Math.min(1, raw / 32768) : raw;
}

export function resolveVadConfigUpdate(
  sessionObj: Record<string, unknown>,
  current: VoiceVadConfig = {
    vadEnabled: true,
    speechThreshold: DEFAULT_VAD_SPEECH_THRESHOLD,
    silenceThreshold: DEFAULT_VAD_SILENCE_THRESHOLD,
    onsetMs: DEFAULT_VAD_ONSET_MS,
    silenceMs: DEFAULT_VAD_SILENCE_MS,
  },
): VoiceVadConfig {
  const next: VoiceVadConfig = { ...current };
  let speechThresholdUpdated = false;
  let silenceThresholdExplicit = false;
  if (typeof sessionObj.vadEnabled === 'boolean') {
    next.vadEnabled = sessionObj.vadEnabled;
  }
  if (typeof sessionObj.silenceMs === 'number' && Number.isFinite(sessionObj.silenceMs)) {
    next.silenceMs = Math.max(20, Math.round(sessionObj.silenceMs));
  }
  if (typeof sessionObj.onsetMs === 'number' && Number.isFinite(sessionObj.onsetMs)) {
    next.onsetMs = Math.max(20, Math.round(sessionObj.onsetMs));
  }
  if (sessionObj.speechThreshold !== undefined) {
    next.speechThreshold = normalizeVadThreshold(sessionObj.speechThreshold, next.speechThreshold);
    speechThresholdUpdated = true;
  }
  if (sessionObj.silenceThreshold !== undefined) {
    next.silenceThreshold = normalizeVadThreshold(sessionObj.silenceThreshold, next.silenceThreshold);
    silenceThresholdExplicit = true;
  }
  if ('turn_detection' in sessionObj) {
    const rawTd = sessionObj.turn_detection;
    if (rawTd === null) {
      next.vadEnabled = false;
    } else if (rawTd && typeof rawTd === 'object' && !Array.isArray(rawTd)) {
      const td = rawTd as Record<string, unknown>;
      if (td.type === 'none' || td.enabled === false || td.vadEnabled === false) {
        next.vadEnabled = false;
      } else if (td.type === 'server_vad' || td.enabled === true || td.vadEnabled === true) {
        next.vadEnabled = true;
      }
      if (td.threshold !== undefined) {
        next.speechThreshold = normalizeVadThreshold(td.threshold, next.speechThreshold);
        speechThresholdUpdated = true;
      }
      if (td.speech_threshold !== undefined) {
        next.speechThreshold = normalizeVadThreshold(td.speech_threshold, next.speechThreshold);
        speechThresholdUpdated = true;
      }
      if (td.speechThreshold !== undefined) {
        next.speechThreshold = normalizeVadThreshold(td.speechThreshold, next.speechThreshold);
        speechThresholdUpdated = true;
      }
      if (td.silence_threshold !== undefined) {
        next.silenceThreshold = normalizeVadThreshold(td.silence_threshold, next.silenceThreshold);
        silenceThresholdExplicit = true;
      }
      if (td.silenceThreshold !== undefined) {
        next.silenceThreshold = normalizeVadThreshold(td.silenceThreshold, next.silenceThreshold);
        silenceThresholdExplicit = true;
      }
      if (typeof td.silence_duration_ms === 'number' && Number.isFinite(td.silence_duration_ms)) {
        next.silenceMs = Math.max(20, Math.round(td.silence_duration_ms));
      }
      if (typeof td.silenceMs === 'number' && Number.isFinite(td.silenceMs)) {
        next.silenceMs = Math.max(20, Math.round(td.silenceMs));
      }
      if (typeof td.onset_ms === 'number' && Number.isFinite(td.onset_ms)) {
        next.onsetMs = Math.max(20, Math.round(td.onset_ms));
      }
      if (typeof td.onsetMs === 'number' && Number.isFinite(td.onsetMs)) {
        next.onsetMs = Math.max(20, Math.round(td.onsetMs));
      }
    }
  }
  if (speechThresholdUpdated && !silenceThresholdExplicit) {
    next.silenceThreshold = Math.min(next.silenceThreshold, next.speechThreshold * 0.65);
  }
  return next;
}
