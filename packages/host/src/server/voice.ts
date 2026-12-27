import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { EventBus } from '../events/bus.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError, notFound, resolveAllowedCorsOrigin } from '../util/http.js';
import { fetchWithTransientRetry } from '../util/fetch-retry.js';
import { newToken, sha256Hex, uuid } from '../util/ids.js';
import {
  getVoiceOptions,
  readSpeechConfig,
  readVoiceConfig,
  streamTtsResponseToChunks,
  synthesizeSpeechFromConfig,
  synthesizeSpeechStreamFromConfig,
  transcribeAudio,
  type VoiceTtsStreamChunk,
} from './external-services.js';
import {
  PcmResampler,
  PcmStreamCoalescer,
  VOICE_CHUNK_DEFAULTS,
  VoiceSentenceChunker,
  WavStreamDecoder,
  createVoiceSynthesisPipeline,
  parseSampleRateHeader,
} from './voice-stream-audio.js';

export {
  PcmResampler,
  PcmStreamCoalescer,
  VOICE_CHUNK_DEFAULTS,
  VoiceSentenceChunker,
  WavStreamDecoder,
  createVoiceSynthesisPipeline,
  parseSampleRateHeader,
};

const VOICE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VOICE_CACHE_MAX_BYTES = 100 * 1024 * 1024;
const VOICE_CALL_DEDUPE_WINDOW_MS = 10_000;
const SAMPLE_RATE = 24_000;
export const DEFAULT_VAD_SPEECH_THRESHOLD = 0.015;
export const DEFAULT_VAD_SILENCE_THRESHOLD = 0.010;
export const DEFAULT_VAD_ONSET_MS = 120;
export const DEFAULT_VAD_SILENCE_MS = 1500;
export const VAD_FRAME_MS = 20;
export const VAD_FRAME_BYTES = (SAMPLE_RATE * 2 * VAD_FRAME_MS) / 1000; // 960 bytes (480 PCM16 samples)

/** Strip markdown formatting and raw URLs so TTS reads crisp spoken text. */
export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split streaming LLM text into speakable chunks using the legacy `VoiceSentenceChunker`
 * thresholds (shorter first segment for fast TTFA, larger follow-up segments for smooth prosody).
 */
export function extractSpeakableSegments(
  buffer: string,
  isFirstChunk: boolean,
): { ready: string[]; rest: string } {
  const chunker = new VoiceSentenceChunker();
  chunker.emittedFirst = !isFirstChunk;
  const ready = chunker.push(buffer);
  return { ready, rest: chunker.getRemainder() };
}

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

export interface NormalizedVoicePreference {
  id: string;
  voiceId: string;
  speed: number;
  language?: string;
}

const LEGACY_VOICE_ALIAS: Record<string, string> = {
  'gentle-female': 'zh-CN-XiaoxiaoNeural',
  'calm-narrator': 'zh-CN-YunxiNeural',
  'crisp-studio': 'nova',
};

function resolveTtsEndpointUrl(): string | null {
  const raw = process.env.ROKBOT_TTS_URL?.trim();
  if (raw !== undefined && raw.length > 0) {
    const lower = raw.toLowerCase();
    if (lower === 'off' || lower === 'disabled' || lower === 'none' || lower === '0' || lower === 'false') {
      return null;
    }
    return raw;
  }
  if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
    return null;
  }
  return 'http://host.docker.internal:5050/v1/audio/speech';
}

function resolveTtsVoiceId(voice: string | undefined, text: string): string {
  const trimmed = voice?.trim() ?? '';
  if (!trimmed || trimmed.toLowerCase() === 'auto') {
    return /[\u4e00-\u9fff]/.test(text) ? 'zh-CN-XiaoxiaoNeural' : 'alloy';
  }
  return LEGACY_VOICE_ALIAS[trimmed] ?? trimmed;
}

export function stripId3v2Header(buf: Buffer): Buffer {
  if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const tagSize =
      ((buf[6]! & 0x7f) << 21) |
      ((buf[7]! & 0x7f) << 14) |
      ((buf[8]! & 0x7f) << 7) |
      (buf[9]! & 0x7f);
    const hasFooter = (buf[5]! & 0x10) !== 0;
    const total = 10 + tagSize + (hasFooter ? 10 : 0);
    if (total > 0 && total < buf.length) {
      return buf.subarray(total);
    }
  }
  return buf;
}

export function isValidMp3Buffer(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // ID3v2 header
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  // MPEG ADTS / layer III frame sync (11 set bits)
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) return true;
  return false;
}

export function estimateMp3DurationMs(buf: Buffer, text: string, speed = 1.0): number {
  if (buf.length > 0) {
    // rokbot-tts emits ~48kbps mono MP3 (~6000 bytes/sec)
    return Math.max(250, Math.round((buf.length / 6000) * 1000));
  }
  const cleanLen = Math.max(1, text.trim().length);
  return Math.max(250, Math.round((cleanLen * 90) / Math.max(0.5, speed)));
}

const CJK_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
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
};

function normalizeChineseNumerals(input: string): string {
  // Normalize 0–99 Chinese numeral sequences (e.g. "四点二十四分" -> "4点24分") so echo matching works across STT digit formats.
  return input.replace(/[一二两三四五六七八九]?十[一二三四五六七八九]?|[零〇一二两三四五六七八九]/g, (m) => {
    if (m.includes('十')) {
      const [tensRaw, onesRaw] = m.split('十');
      const tens = tensRaw ? (CJK_DIGIT_MAP[tensRaw] ?? 1) : 1;
      const ones = onesRaw ? (CJK_DIGIT_MAP[onesRaw] ?? 0) : 0;
      return String(tens * 10 + ones);
    }
    const d = CJK_DIGIT_MAP[m];
    return d !== undefined ? String(d) : m;
  });
}

function normalizeForEchoMatch(raw: string): string {
  return normalizeChineseNumerals(raw.toLowerCase()).replace(/[^\p{L}\p{N}]/gu, '');
}

function isEligibleEchoClause(normClause: string): boolean {
  const cjkCount = (normClause.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjkCount >= 5) return true;
  if (cjkCount >= 2 && normClause.length >= 8) return true;
  return normClause.length >= 14;
}

function lcsLength(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) {
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      curr[j] = ca === b.charCodeAt(j - 1) ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[n]!;
}

function computeEchoOverlapScore(normClause: string, normAssistant: string): number {
  if (!normClause || !normAssistant) return 0;
  if (normAssistant.includes(normClause)) return 1;
  const clen = normClause.length;
  const winLen = Math.min(normAssistant.length, clen + 4);
  const step = Math.max(1, Math.floor(clen / 4));
  let best = 0;
  for (let start = 0; start <= Math.max(0, normAssistant.length - clen + 2); start += step) {
    const window = normAssistant.slice(start, start + winLen);
    if (window.length < Math.min(4, clen)) break;
    const score = lcsLength(normClause, window) / clen;
    if (score > best) best = score;
    if (best >= 0.85) break;
  }
  return best;
}

/**
 * Strip speaker-leaked assistant echo from an STT transcript (pure self-echo -> '',
 * or leading echoed assistant clause followed by real user speech -> user speech only).
 * Short utterances (< 5 CJK chars / < 14 Latin chars) are never stripped to avoid false positives.
 */
export function stripAssistantEchoFromTranscript(transcript: string, recentAssistantText: string): string {
  const trimmed = transcript.trim();
  if (!trimmed || !recentAssistantText.trim()) return trimmed;
  const normAssistant = normalizeForEchoMatch(recentAssistantText);
  const normFull = normalizeForEchoMatch(trimmed);
  if (!normAssistant || !normFull) return trimmed;

  if (isEligibleEchoClause(normFull) && computeEchoOverlapScore(normFull, normAssistant) >= 0.7) {
    return '';
  }

  // Split by strong sentence terminators (grouping runs like "……", "...", "？！") while keeping terminators attached.
  const clauses = (trimmed.match(/[^。！？!?…\n]+(?:[。！？!?…\n]+|$)/gu) ?? [trimmed])
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length <= 1) return trimmed;

  let dropCount = 0;
  while (dropCount < clauses.length) {
    const normClause = normalizeForEchoMatch(clauses[dropCount]!);
    if (!isEligibleEchoClause(normClause)) break;
    if (computeEchoOverlapScore(normClause, normAssistant) >= 0.65) {
      dropCount += 1;
    } else {
      break;
    }
  }
  if (dropCount === 0) return trimmed;
  return clauses
    .slice(dropCount)
    .join(' ')
    .replace(/^[。！？!?….,，、\s]+/u, '')
    .trim();
}

/**
 * Synthesize real speech audio via `rokbot-tts` (POST /v1/audio/speech, MP3).
 * Falls back to local audible demo WAV only when `ROKBOT_TTS_URL` is disabled or unreachable.
 */
export async function synthesizeSpeechAudio(opts: {
  text: string;
  voice?: string;
  speed?: number;
  signal?: AbortSignal;
  dataDir?: string;
  fetchImpl?: FetchLike;
  onError?: (err: string) => void;
}): Promise<{ buffer: Buffer; contentType: string; isFallback: boolean }> {
  const inputText = opts.text.trim() || ' ';
  const resolvedVoice = resolveTtsVoiceId(opts.voice, inputText);
  const resolvedSpeed =
    typeof opts.speed === 'number' && Number.isFinite(opts.speed)
      ? Math.round(Math.max(0.5, Math.min(2.0, opts.speed)) * 100) / 100
      : 1.0;

  if (opts.dataDir) {
    const cfgRes = await synthesizeSpeechFromConfig(opts.dataDir, {
      text: inputText,
      voice: opts.voice,
      speed: resolvedSpeed,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
      onError: opts.onError,
    });
    if (cfgRes) {
      return cfgRes;
    }
    if (opts.signal?.aborted) {
      return { buffer: Buffer.alloc(0), contentType: 'audio/wav', isFallback: true };
    }
  }

  const ttsUrl = resolveTtsEndpointUrl();
  if (ttsUrl) {
    if (opts.signal?.aborted) {
      return { buffer: Buffer.alloc(0), contentType: 'audio/wav', isFallback: true };
    }
    const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const apiKey = process.env.ROKBOT_TTS_API_KEY?.trim();
    const timeoutSig = AbortSignal.timeout(12000);
    const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;
    try {
      const resp = await fetchWithTransientRetry(
        fetchFn,
        ttsUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: 'tts-1',
            input: inputText,
            voice: resolvedVoice,
            speed: resolvedSpeed,
            response_format: 'mp3',
          }),
          signal,
        },
        { delaysMs: [350], signal },
      );
      if (resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
        if (buf.length > 0 && !rawCt.includes('application/json') && !rawCt.includes('text/')) {
          const contentType = rawCt.includes('wav')
            ? 'audio/wav'
            : rawCt.includes('audio/')
              ? rawCt.split(';')[0]!.trim()
              : 'audio/mpeg';
          return { buffer: buf, contentType, isFallback: false };
        }
      }
    } catch {
      if (opts.signal?.aborted) {
        return { buffer: Buffer.alloc(0), contentType: 'audio/wav', isFallback: true };
      }
      // Fall through to deterministic local WAV synthesis when rokbot-tts is unreachable
    }
  }

  const { wav } = synthesizeDemoWav(inputText, { voiceId: resolvedVoice, speed: resolvedSpeed });
  return { buffer: wav, contentType: 'audio/wav', isFallback: true };
}

function hasConfiguredVoiceTts(dataDir: string | undefined): boolean {
  if (!dataDir) return false;
  const cfg = readVoiceConfig(dataDir);
  if (!cfg || cfg.tts?.enabled === false) return false;
  if (cfg.tts?.endpoint?.trim()) return true;
  return Array.isArray(cfg.ttsFallbacks) && cfg.ttsFallbacks.some((fb) => fb && fb.enabled !== false && fb.endpoint?.trim());
}

/**
 * Stream speech synthesis as continuous 24kHz mono PCM16 chunks (with automatic MP3 fallback
 * when upstream relays ignore `wav`/`pcm` or return compressed audio).
 */
export async function* synthesizeSpeechStreamAudio(opts: {
  text: string;
  voice?: string;
  speed?: number;
  signal?: AbortSignal;
  dataDir?: string;
  fetchImpl?: FetchLike;
  allowDemoFallback?: boolean;
  onError?: (err: string) => void;
}): AsyncGenerator<VoiceTtsStreamChunk> {
  const inputText = opts.text.trim() || ' ';
  const resolvedVoice = resolveTtsVoiceId(opts.voice, inputText);
  const resolvedSpeed =
    typeof opts.speed === 'number' && Number.isFinite(opts.speed)
      ? Math.round(Math.max(0.5, Math.min(2.0, opts.speed)) * 100) / 100
      : 1.0;

  if (opts.signal?.aborted) return;

  if (hasConfiguredVoiceTts(opts.dataDir)) {
    try {
      let yieldedAny = false;
      for await (const chunk of synthesizeSpeechStreamFromConfig(opts.dataDir!, {
        text: inputText,
        voice: opts.voice,
        speed: resolvedSpeed,
        signal: opts.signal,
        fetchImpl: opts.fetchImpl,
        onError: opts.onError,
      })) {
        yieldedAny = true;
        yield chunk;
      }
      if (yieldedAny) return;
    } catch (err) {
      if (opts.signal?.aborted) return;
      opts.onError?.(err instanceof Error ? err.message : String(err));
      return;
    }
  }

  const ttsUrl = resolveTtsEndpointUrl();
  if (ttsUrl) {
    if (opts.signal?.aborted) return;
    const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const apiKey = process.env.ROKBOT_TTS_API_KEY?.trim();
    const timeoutSig = AbortSignal.timeout(20_000);
    const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;
    let lastError = '';
    for (const fmt of ['wav', 'pcm', 'mp3'] as const) {
      try {
        const resp = await fetchWithTransientRetry(
          fetchFn,
          ttsUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({
              model: 'tts-1',
              input: inputText,
              voice: resolvedVoice,
              speed: resolvedSpeed,
              response_format: fmt,
            }),
            signal,
          },
          { delaysMs: [350], signal },
        );
        if (!resp.ok) {
          lastError = `TTS HTTP ${resp.status}`;
          const canRetryFmt = fmt !== 'mp3' && [400, 415, 422].includes(resp.status) && !signal.aborted;
          await resp.body?.cancel().catch(() => {});
          if (canRetryFmt) continue;
          break;
        }
        yield* streamTtsResponseToChunks(resp, { signal });
        return;
      } catch (err) {
        if (opts.signal?.aborted) return;
        lastError = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    if (opts.allowDemoFallback) {
      yield { kind: 'pcm', data: synthesizeDemoWav(inputText, { voiceId: resolvedVoice, speed: resolvedSpeed }).pcm };
      return;
    }
    if (lastError) opts.onError?.(lastError);
    return;
  }

  if (opts.allowDemoFallback) {
    yield { kind: 'pcm', data: synthesizeDemoWav(inputText, { voiceId: resolvedVoice, speed: resolvedSpeed }).pcm };
    return;
  }
  opts.onError?.('TTS provider is unavailable');
}

export async function fetchTtsVoices(): Promise<Array<{ id: string; name: string; language?: string }>> {
  const ttsUrl = resolveTtsEndpointUrl();
  if (!ttsUrl) return [];
  const voicesUrl = ttsUrl.replace(/\/v1\/audio\/speech\/?$/, '/v1/voices');
  const apiKey = process.env.ROKBOT_TTS_API_KEY?.trim();
  try {
    const resp = await fetch(voicesUrl, {
      method: 'GET',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(3000),
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { voices?: Array<{ name?: string; language?: string }> };
    if (!Array.isArray(data.voices)) return [];
    return data.voices
      .filter((v) => typeof v?.name === 'string' && v.name.trim().length > 0)
      .map((v) => ({
        id: v.name!.trim(),
        name: v.name!.trim(),
        ...(typeof v.language === 'string' && v.language.trim() ? { language: v.language.trim() } : {}),
      }));
  } catch {
    return [];
  }
}

export interface VoiceCallTurnRecord {
  speaker: 'user' | 'assistant';
  text: string;
  timestampMs: number;
  hasCachedAudio: boolean;
}

export interface VoiceCallRecord {
  id: string;
  agentId: string;
  userId: string;
  startedAtMs: number;
  endedAtMs: number | null;
  durationMs: number;
  status: 'active' | 'completed' | 'failed';
  turns: VoiceCallTurnRecord[];
  summary: string;
  receiptEntryId: string | null;
  createdAtMs: number;
}

interface PendingVoiceSession {
  secret: string;
  callId: string;
  agentId: string;
  userId: string;
  deviceId: string | null;
  audioProcessing: string;
  voice: NormalizedVoicePreference;
  expiresAtMs: number;
}

interface ActiveAgentCall {
  callId: string;
  agentId?: string;
  userId: string;
  startedAt: number;
  ws: WebSocket;
  voice: NormalizedVoicePreference;
  onTransferred?: (toAgentId: string) => void;
  onMainThreadNotice?: (notice: { kind: 'approval-needed' | 'task-completed'; summary: string }) => void;
}

export function normalizeVoicePreference(
  raw: unknown,
  fallback: Partial<NormalizedVoicePreference> = {},
): NormalizedVoicePreference {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const idRaw =
    (typeof obj.id === 'string' && obj.id.trim()) ||
    (typeof obj.voiceId === 'string' && obj.voiceId.trim()) ||
    fallback.voiceId ||
    fallback.id ||
    'alloy';
  const speedRaw = typeof obj.speed === 'number' && Number.isFinite(obj.speed) ? obj.speed : (fallback.speed ?? 1.0);
  const speed = Math.round(Math.max(0.5, Math.min(2.0, speedRaw)) * 100) / 100;
  const languageRaw =
    (typeof obj.language === 'string' && obj.language.trim()) ||
    (typeof fallback.language === 'string' && fallback.language.trim()) ||
    undefined;
  return {
    id: idRaw,
    voiceId: idRaw,
    speed,
    ...(languageRaw ? { language: languageRaw } : {}),
  };
}

export function encodePcm16ToWav(pcm: Buffer, sampleRate = SAMPLE_RATE, channels = 1): Buffer {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16); // PCM fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM format
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

export function isValidWavBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 44 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

export function estimateWavDurationMs(wav: Buffer): number {
  if (!isValidWavBuffer(wav)) return 0;
  const byteRate = wav.readUInt32LE(28);
  if (byteRate <= 0) return 0;
  const dataBytes = Math.max(0, wav.length - 44);
  return Math.max(1, Math.round((dataBytes / byteRate) * 1000));
}

/**
 * Cleanroom demo WAV synthesizer: generates an audible, gently enveloped PCM16 RIFF/WAVE
 * chime sequence whose pitch and duration reflect the voice ID, text, and playback speed.
 */
export function synthesizeDemoWav(
  text: string,
  voice?: Partial<NormalizedVoicePreference>,
): { wav: Buffer; pcm: Buffer; durationMs: number } {
  const pref = normalizeVoicePreference(voice);
  const voiceBaseFreq: Record<string, number> = {
    alloy: 330,
    nova: 440,
    shimmer: 523.25,
    echo: 261.63,
    fable: 392,
    onyx: 220,
  };
  const baseFreq = voiceBaseFreq[pref.voiceId.toLowerCase()] ?? 349.23;
  const cleanLen = Math.max(1, Math.min(80, text.trim().length));
  // Short, crisp audible clip (220ms..900ms) scaled inversely by speed
  const baseDurationMs = Math.min(900, Math.max(220, 180 + cleanLen * 12));
  const durationMs = Math.max(150, Math.round(baseDurationMs / pref.speed));
  const totalSamples = Math.max(160, Math.floor((SAMPLE_RATE * durationMs) / 1000));
  const pcm = Buffer.alloc(totalSamples * 2);

  // Subtle harmonic progression based on text hash so distinct replies sound distinct
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  const ratios = [1.0, 1.125, 1.25, 1.5];

  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    const progress = i / totalSamples;
    const seg = Math.min(3, Math.floor(progress * 4));
    const ratio = ratios[(seg + (hash % ratios.length)) % ratios.length]!;
    const freq = baseFreq * ratio;
    const env = Math.sin(Math.PI * Math.min(1, progress)) * 0.25;
    const sample = Math.sin(2 * Math.PI * freq * t) * 0.7 + Math.sin(2 * Math.PI * freq * 2 * t) * 0.3;
    const val = Math.max(-32767, Math.min(32767, Math.round(sample * env * 32767)));
    pcm.writeInt16LE(val, i * 2);
  }

  const wav = encodePcm16ToWav(pcm, SAMPLE_RATE, 1);
  return { wav, pcm, durationMs };
}

function normalizeCacheText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function isAutoVoiceSummary(summary: string): boolean {
  return /^Voice call \(\d+(?: turns?|s)\)$/.test(summary.trim());
}

function mergeVoiceCallTurns(
  existing: VoiceCallTurnRecord[],
  incoming: VoiceCallTurnRecord[],
): VoiceCallTurnRecord[] {
  if (incoming.length === 0) return existing.map((t) => ({ ...t }));
  if (existing.length === 0) return incoming.map((t) => ({ ...t }));
  const merged = existing.map((t) => ({ ...t }));
  const matchedIdx = new Set<number>();
  for (const inc of incoming) {
    const incNorm = normalizeCacheText(inc.text);
    if (!incNorm) continue;
    let match = -1;
    for (let i = 0; i < merged.length; i++) {
      if (matchedIdx.has(i)) continue;
      const ex = merged[i]!;
      if (ex.speaker === inc.speaker && normalizeCacheText(ex.text) === incNorm) {
        match = i;
        break;
      }
    }
    if (match >= 0) {
      matchedIdx.add(match);
      const ex = merged[match]!;
      ex.hasCachedAudio = Boolean(ex.hasCachedAudio || inc.hasCachedAudio);
    } else {
      merged.push({ ...inc });
    }
  }
  return merged;
}

export class VoiceGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  private readonly pending = new Map<string, PendingVoiceSession>();
  private readonly activeCallsByDevice = new Map<string, { callId: string; agentId: string; startedAt: number; ws: WebSocket }>();
  private readonly activeCallsByAgent = new Map<string, ActiveAgentCall>();

  constructor(
    private readonly db: HostDatabase,
    private readonly bus?: EventBus,
    private readonly kernel?: AgentKernel,
    private readonly fetchImpl?: FetchLike,
  ) {}

  createSession(params: {
    agentId: string;
    userId: string;
    deviceId: string | null;
    audioProcessing?: string;
    voice?: unknown;
    origin: string;
  }) {
    const now = Date.now();
    for (const [k, v] of this.pending) {
      if (v.expiresAtMs <= now) this.pending.delete(k);
    }
    if (this.pending.size >= 128) {
      throw new HttpError(429, 'too many pending voice sessions');
    }
    let userPendingCount = 0;
    for (const v of this.pending.values()) {
      if (v.userId === params.userId) userPendingCount += 1;
    }
    if (userPendingCount >= 8) {
      throw new HttpError(429, 'too many pending voice sessions for this user');
    }
    const agent = this.db.getAgentRecord(params.agentId);
    const voiceDefaults = getVoiceOptions(this.db.dataDir).defaults;
    const persistedVoice = normalizeVoicePreference(agent?.voice, {
      voiceId: voiceDefaults.voiceId,
      speed: voiceDefaults.speed,
    });
    const voice = params.voice ? normalizeVoicePreference(params.voice, persistedVoice) : persistedVoice;
    if (params.voice && agent) {
      this.db.updateAgentFields(params.agentId, { voice: { ...voice } });
    }

    const callId = `vcall-${uuid().slice(0, 12)}`;
    const clientSecret = newToken(); // 43-char base64url
    const expiresAtMs = now + 60_000;
    this.pending.set(clientSecret, {
      secret: clientSecret,
      callId,
      agentId: params.agentId,
      userId: params.userId,
      deviceId: params.deviceId,
      audioProcessing: params.audioProcessing ?? 'native-aec-v1',
      voice,
      expiresAtMs,
    });
    const wsOrigin = params.origin.replace(/^http/i, 'ws');
    const transferTargets = this.db
      .listAgentRecordsForUser(params.userId, 'member')
      .filter((a) => !a.isGroup && a.id !== params.agentId)
      .map((a) => ({ agentId: a.id, name: a.name, role: a.role || 'assistant' }));
    const voiceFileCfg = readVoiceConfig(this.db.dataDir);
    const modelName =
      voiceFileCfg?.tts?.model?.trim() ||
      (this.kernel?.isDemoLlmMode() ? 'rokbot-voice-demo-1' : 'gpt-4o-realtime-preview');
    return {
      callId,
      clientSecret,
      websocketUrl: `${wsOrigin}/local/voice/realtime`,
      model: modelName,
      voice,
      transferTargets,
      handoffGreeting: `Hello, this is ${agent?.name ?? 'your assistant'} ready to continue our call.`,
      expiresAtUnixSeconds: Math.floor(expiresAtMs / 1000),
    };
  }

  transferActiveCall(params: {
    callId: string;
    userId: string;
    fromAgentId: string;
    toAgentId: string;
    toAgentName?: string;
    reason?: string;
    turns?: (VoiceCallTurnRecord | Record<string, unknown>)[];
  }) {
    const now = Date.now();
    const targetAgent = this.db.getAgentRecord(params.toAgentId);
    const targetName = params.toAgentName || targetAgent?.name || params.toAgentId;
    const handoffGreeting = `Hi, ${targetName} here — taking over the call${params.reason ? ` (${params.reason})` : ''}.`;

    const existing = this.db.db
      .prepare('SELECT id, agent_id, user_id FROM voice_calls WHERE id = ?')
      .get(params.callId) as { id: string; agent_id: string; user_id: string } | undefined;
    if (existing) {
      if (existing.user_id !== params.userId || existing.agent_id !== params.fromAgentId) {
        throw notFound(`voice call not found: ${params.callId}`);
      }
      const res = this.db.db
        .prepare(
          'UPDATE voice_calls SET agent_id = ?, transferred_from_agent_id = ?, transferred_to_agent_id = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ? AND user_id = ?',
        )
        .run(params.toAgentId, params.fromAgentId, params.toAgentId, now, params.callId, params.fromAgentId, params.userId);
      if (res.changes === 0) {
        throw notFound(`voice call not found: ${params.callId}`);
      }
    } else {
      const turns = Array.isArray(params.turns) ? params.turns : [];
      this.db.db
        .prepare(
          `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, transferred_from_agent_id, transferred_to_agent_id, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, NULL, 0, 'active', ?, '', NULL, ?, ?, ?, ?)`,
        )
        .run(params.callId, params.toAgentId, params.userId, now, JSON.stringify(turns), params.fromAgentId, params.toAgentId, now, now);
    }

    const active = this.activeCallsByAgent.get(params.fromAgentId);
    if (active && active.callId === params.callId) {
      this.activeCallsByAgent.delete(params.fromAgentId);
      active.agentId = params.toAgentId;
      active.onTransferred?.(params.toAgentId);
      this.activeCallsByAgent.set(params.toAgentId, active);
      for (const dev of this.activeCallsByDevice.values()) {
        if (dev.callId === params.callId) dev.agentId = params.toAgentId;
      }
      if (active.ws.readyState === active.ws.OPEN) {
        try {
          active.ws.send(
            JSON.stringify({
              event_id: uuid(),
              type: 'voice.transferred',
              callId: params.callId,
              fromAgentId: params.fromAgentId,
              toAgentId: params.toAgentId,
              toAgentName: targetName,
              handoffGreeting,
            }),
          );
        } catch {
          // ignore closed socket
        }
      }
    }

    this.bus?.publish(
      'voice-transfer',
      {
        callId: params.callId,
        fromAgentId: params.fromAgentId,
        toAgentId: params.toAgentId,
        toAgentName: targetName,
        handoffGreeting,
      },
      { ownerUserId: params.userId, agentId: params.toAgentId },
    );

    this.bus?.publish(
      'voice-call-nudge',
      {
        agentId: params.toAgentId,
        callId: params.callId,
        reason: 'transfer',
        label: `Voice transfer to ${targetName}`,
      },
      { ownerUserId: params.userId, agentId: params.toAgentId },
    );

    return {
      ok: true,
      callId: params.callId,
      fromAgentId: params.fromAgentId,
      toAgentId: params.toAgentId,
      toAgentName: targetName,
      handoffGreeting,
    };
  }

  getStatus() {
    const voiceCfg = readVoiceConfig(this.db.dataDir);
    const speechCfg = readSpeechConfig(this.db.dataDir);
    const hasRealEndpoint = Boolean(
      (voiceCfg?.enabled && voiceCfg?.tts?.endpoint?.trim()) ||
        resolveTtsEndpointUrl() ||
        (speechCfg?.enabled !== false && speechCfg?.endpoint?.trim()),
    );
    const enabled = voiceCfg ? voiceCfg.enabled !== false : true;
    const configured = hasRealEndpoint || Boolean(this.kernel?.isDemoLlmMode());
    return {
      enabled,
      configured,
      activeSessions: this.activeCallsByDevice.size,
    };
  }

  updateActiveSessionVoice(agentId: string, voice: NormalizedVoicePreference): boolean {
    const active = this.activeCallsByAgent.get(agentId);
    if (!active || active.ws.readyState !== active.ws.OPEN) {
      return false;
    }
    active.voice = voice;
    try {
      active.ws.send(
        JSON.stringify({
          event_id: uuid(),
          type: 'session.updated',
          session: {
            id: active.callId,
            callId: active.callId,
            voice: voice.voiceId,
            speed: voice.speed,
            ...(voice.language ? { language: voice.language } : {}),
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  getLatestCallRecord(agentId: string): VoiceCallRecord | null {
    const r = this.db.db
      .prepare('SELECT * FROM voice_calls WHERE agent_id = ? ORDER BY started_at_ms DESC LIMIT 1')
      .get(agentId) as Record<string, unknown> | undefined;
    if (!r) return null;
    let turns: VoiceCallTurnRecord[] = [];
    try {
      const parsed = JSON.parse(String(r.turns_json ?? '[]'));
      if (Array.isArray(parsed)) turns = parsed as VoiceCallTurnRecord[];
    } catch {
      turns = [];
    }
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      userId: String(r.user_id),
      startedAtMs: Number(r.started_at_ms),
      endedAtMs: r.ended_at_ms !== null && r.ended_at_ms !== undefined ? Number(r.ended_at_ms) : null,
      durationMs: Number(r.duration_ms ?? 0),
      status: (r.status as VoiceCallRecord['status']) ?? 'completed',
      turns,
      summary: String(r.summary ?? ''),
      receiptEntryId: typeof r.receipt_entry_id === 'string' ? r.receipt_entry_id : null,
      createdAtMs: Number(r.created_at_ms),
    };
  }

  getCallForAgent(agentId: string) {
    const call = this.activeCallsByAgent.get(agentId);
    const lastCall = this.getLatestCallRecord(agentId);
    return call
      ? { active: true, callId: call.callId, startedAt: call.startedAt, lastCall }
      : { active: false, lastCall };
  }

  /* -------------------------- Disk Audio Cache -------------------------- */

  private turnCachePath(agentId: string, speaker: 'user' | 'assistant', text: string, ext: 'mp3' | 'wav' = 'wav'): string {
    const safeAgent = agentId.replace(/[^A-Za-z0-9_.-]/g, '_');
    const hash = sha256Hex(`${speaker}\0${normalizeCacheText(text)}`);
    return path.join(this.db.voiceCacheDir, safeAgent, `${hash}.${ext}`);
  }

  cacheTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
    buf: Buffer,
    mimeType = 'audio/mpeg',
  ): boolean {
    if (!text.trim() || buf.length === 0) return false;
    const isMp3 = mimeType.toLowerCase().includes('mpeg') || mimeType.toLowerCase().includes('mp3');
    if (isMp3 && isValidMp3Buffer(buf)) {
      const filePath = this.turnCachePath(agentId, speaker, text, 'mp3');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, buf);
      this.pruneCacheIfNeeded();
      return true;
    }
    return this.cacheTurnWav(agentId, speaker, text, buf);
  }

  cacheTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string, wav: Buffer): boolean {
    if (!text.trim() || !isValidWavBuffer(wav)) return false;
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, wav);
    this.pruneCacheIfNeeded();
    return true;
  }

  readCachedTurnAudio(
    agentId: string,
    speaker: 'user' | 'assistant',
    text: string,
  ): { buffer: Buffer; mimeType: 'audio/mpeg' | 'audio/wav' } | null {
    for (const ext of ['mp3', 'wav'] as const) {
      const filePath = this.turnCachePath(agentId, speaker, text, ext);
      if (!fs.existsSync(filePath)) continue;
      try {
        const stat = fs.statSync(filePath);
        if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
          fs.unlinkSync(filePath);
          continue;
        }
        const buf = fs.readFileSync(filePath);
        if (ext === 'mp3' && isValidMp3Buffer(buf)) {
          return { buffer: buf, mimeType: 'audio/mpeg' };
        }
        if (ext === 'wav' && isValidWavBuffer(buf)) {
          return { buffer: buf, mimeType: 'audio/wav' };
        }
      } catch {
        // try next format
      }
    }
    return null;
  }

  readCachedTurnWav(agentId: string, speaker: 'user' | 'assistant', text: string): Buffer | null {
    const filePath = this.turnCachePath(agentId, speaker, text, 'wav');
    if (!fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (Date.now() - stat.mtimeMs > VOICE_CACHE_TTL_MS) {
        fs.unlinkSync(filePath);
        return null;
      }
      const buf = fs.readFileSync(filePath);
      return isValidWavBuffer(buf) ? buf : null;
    } catch {
      return null;
    }
  }

  private pruneCacheIfNeeded(): void {
    try {
      if (!fs.existsSync(this.db.voiceCacheDir)) return;
      const files: { path: string; size: number; mtimeMs: number }[] = [];
      let totalSize = 0;
      const now = Date.now();
      for (const dir of fs.readdirSync(this.db.voiceCacheDir)) {
        const subDir = path.join(this.db.voiceCacheDir, dir);
        if (!fs.statSync(subDir).isDirectory()) continue;
        for (const fn of fs.readdirSync(subDir)) {
          const full = path.join(subDir, fn);
          const st = fs.statSync(full);
          if (now - st.mtimeMs > VOICE_CACHE_TTL_MS) {
            fs.unlinkSync(full);
            continue;
          }
          totalSize += st.size;
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      if (totalSize > VOICE_CACHE_MAX_BYTES) {
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of files) {
          if (totalSize <= VOICE_CACHE_MAX_BYTES * 0.8) break;
          fs.unlinkSync(f.path);
          totalSize -= f.size;
        }
      }
    } catch {
      // ignore pruning errors
    }
  }

  replayTurn(params: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: unknown;
    callId?: string;
  }): {
    ok: true;
    audioBase64: string;
    audio: string;
    mimeType: 'audio/mpeg' | 'audio/wav';
    source: 'cache' | 'tts';
    durationMs: number;
  } {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const cached = this.readCachedTurnAudio(params.agentId, params.speaker, trimmed);
    if (cached) {
      const b64 = cached.buffer.toString('base64');
      const durationMs =
        cached.mimeType === 'audio/mpeg'
          ? estimateMp3DurationMs(cached.buffer, trimmed)
          : estimateWavDurationMs(cached.buffer);
      return {
        ok: true,
        audioBase64: b64,
        audio: b64,
        mimeType: cached.mimeType,
        source: 'cache',
        durationMs,
      };
    }

    if (params.speaker === 'user') {
      throw new HttpError(404, 'Audio cache expired', undefined, {
        ok: false,
        error: 'Audio cache expired',
        code: 'cache_expired',
      });
    }

    const agent = this.db.getAgentRecord(params.agentId);
    const resolvedVoice = normalizeVoicePreference(params.voice, normalizeVoicePreference(agent?.voice));
    const { wav, durationMs } = synthesizeDemoWav(trimmed, resolvedVoice);
    this.cacheTurnWav(params.agentId, 'assistant', trimmed, wav);
    const b64 = wav.toString('base64');
    return {
      ok: true,
      audioBase64: b64,
      audio: b64,
      mimeType: 'audio/wav',
      source: 'tts',
      durationMs,
    };
  }

  async replayTurnAsync(params: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: unknown;
    callId?: string;
  }): Promise<{
    ok: true;
    audioBase64: string;
    audio: string;
    mimeType: 'audio/mpeg' | 'audio/wav';
    source: 'cache' | 'tts';
    durationMs: number;
  }> {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new HttpError(400, 'text is required');
    }
    const cached = this.readCachedTurnAudio(params.agentId, params.speaker, trimmed);
    if (cached) {
      const b64 = cached.buffer.toString('base64');
      const durationMs =
        cached.mimeType === 'audio/mpeg'
          ? estimateMp3DurationMs(cached.buffer, trimmed)
          : estimateWavDurationMs(cached.buffer);
      return {
        ok: true,
        audioBase64: b64,
        audio: b64,
        mimeType: cached.mimeType,
        source: 'cache',
        durationMs,
      };
    }

    if (params.speaker === 'user') {
      throw new HttpError(404, 'Audio cache expired', undefined, {
        ok: false,
        error: 'Audio cache expired',
        code: 'cache_expired',
      });
    }

    const agent = this.db.getAgentRecord(params.agentId);
    const resolvedVoice = normalizeVoicePreference(params.voice, normalizeVoicePreference(agent?.voice));
    const synth = await synthesizeSpeechAudio({
      text: trimmed,
      voice: resolvedVoice.voiceId,
      speed: resolvedVoice.speed,
      dataDir: this.db.dataDir,
      fetchImpl: this.fetchImpl,
    });
    const mimeType: 'audio/mpeg' | 'audio/wav' =
      synth.contentType.includes('mpeg') || synth.contentType.includes('mp3') ? 'audio/mpeg' : 'audio/wav';
    this.cacheTurnAudio(params.agentId, 'assistant', trimmed, synth.buffer, mimeType);
    const durationMs =
      mimeType === 'audio/mpeg'
        ? estimateMp3DurationMs(synth.buffer, trimmed, resolvedVoice.speed)
        : estimateWavDurationMs(synth.buffer);
    const b64 = synth.buffer.toString('base64');
    return {
      ok: true,
      audioBase64: b64,
      audio: b64,
      mimeType,
      source: 'tts',
      durationMs,
    };
  }

  /* ----------------------- Call Receipt Persistence ----------------------- */

  recordVoiceCall(params: {
    agentId: string;
    userId: string;
    callId?: string;
    startedAtMs?: number;
    endedAtMs?: number;
    durationMs?: number;
    turns?: VoiceCallTurnRecord[];
    summary?: string;
    ending?: string;
    audioBase64?: string;
    dedupeWindowMs?: number;
  }): { ok: true; callId: string; entryId: string; deduplicated: boolean } {
    const now = Date.now();
    const dedupeWindowMs =
      params.dedupeWindowMs !== undefined && Number.isFinite(params.dedupeWindowMs)
        ? Math.max(0, params.dedupeWindowMs)
        : VOICE_CALL_DEDUPE_WINDOW_MS;
    const requestedCallId = params.callId?.trim() || undefined;
    const incomingStartedAtMs =
      params.startedAtMs !== undefined && Number.isFinite(params.startedAtMs) ? params.startedAtMs : undefined;
    const incomingEndedAtMs =
      params.endedAtMs !== undefined && Number.isFinite(params.endedAtMs) ? params.endedAtMs : now;
    const incomingDurationMs =
      params.durationMs !== undefined && Number.isFinite(params.durationMs)
        ? Math.max(0, Math.round(params.durationMs))
        : undefined;
    const incomingTurns: VoiceCallTurnRecord[] = Array.isArray(params.turns)
      ? params.turns.map((t) => ({ ...t }))
      : [];
    const incomingSummary = params.summary?.trim() || undefined;
    const incomingEnding = params.ending?.trim() || undefined;

    const tx = this.db.db.transaction(() => {
      type ExistingVoiceCallRow = {
        id: string;
        agent_id: string;
        user_id: string;
        started_at_ms: number;
        ended_at_ms: number | null;
        duration_ms: number;
        status: string;
        turns_json: string;
        summary: string;
        receipt_entry_id: string | null;
        created_at_ms: number;
      };

      let existing: ExistingVoiceCallRow | undefined;

      // 1. Exact callId match for this agent
      if (requestedCallId) {
        const byId = this.db.db
          .prepare('SELECT * FROM voice_calls WHERE id = ? AND agent_id = ?')
          .get(requestedCallId, params.agentId) as ExistingVoiceCallRow | undefined;
        if (byId) existing = byId;
      }

      // 2. Active WS call match for same (agentId, userId) when recordVoiceCall races ahead of WS close
      let activeBoundCallId: string | undefined;
      let activeBoundStartedAt: number | undefined;
      if (!existing) {
        const activeCall = this.activeCallsByAgent.get(params.agentId);
        if (
          activeCall &&
          activeCall.userId === params.userId &&
          Math.abs(incomingEndedAtMs - now) <= dedupeWindowMs
        ) {
          activeBoundCallId = activeCall.callId;
          activeBoundStartedAt = activeCall.startedAt;
          const byActiveId = this.db.db
            .prepare('SELECT * FROM voice_calls WHERE id = ? AND agent_id = ?')
            .get(activeCall.callId, params.agentId) as ExistingVoiceCallRow | undefined;
          if (byActiveId) existing = byActiveId;
        }
      }

      // 3. Same (agentId, userId) ended within dedupeWindowMs (default 10s)
      if (!existing && dedupeWindowMs > 0) {
        const recent = this.db.db
          .prepare(
            `SELECT * FROM voice_calls
             WHERE agent_id = ?
               AND user_id = ?
               AND ended_at_ms IS NOT NULL
               AND ABS(ended_at_ms - ?) <= ?
             ORDER BY ended_at_ms DESC, created_at_ms DESC
             LIMIT 1`,
          )
          .get(params.agentId, params.userId, incomingEndedAtMs, dedupeWindowMs) as ExistingVoiceCallRow | undefined;
        if (recent) existing = recent;
      }

      // Resolve canonical callId (guard against cross-agent primary key collisions)
      let callId = existing?.id ?? activeBoundCallId ?? requestedCallId ?? `vcall-${uuid().slice(0, 12)}`;
      if (!existing) {
        const collision = this.db.db
          .prepare('SELECT agent_id FROM voice_calls WHERE id = ?')
          .get(callId) as { agent_id: string } | undefined;
        if (collision && collision.agent_id !== params.agentId) {
          callId = `vcall-${uuid().slice(0, 12)}`;
        }
      }

      let existingTurns: VoiceCallTurnRecord[] = [];
      if (existing) {
        try {
          const parsed = JSON.parse(String(existing.turns_json ?? '[]'));
          if (Array.isArray(parsed)) existingTurns = parsed as VoiceCallTurnRecord[];
        } catch {
          existingTurns = [];
        }
      }

      const turns = existing ? mergeVoiceCallTurns(existingTurns, incomingTurns) : incomingTurns;

      // Optionally cache audioBase64 if provided for the last turn
      if (typeof params.audioBase64 === 'string' && params.audioBase64.trim() && turns.length > 0) {
        try {
          const buf = Buffer.from(params.audioBase64.trim(), 'base64');
          const lastTurn = turns[turns.length - 1]!;
          if (isValidWavBuffer(buf) && lastTurn.text) {
            this.cacheTurnWav(params.agentId, lastTurn.speaker, lastTurn.text, buf);
            lastTurn.hasCachedAudio = true;
          }
        } catch {
          // ignore invalid base64
        }
      }

      const startedAtMs = existing
        ? incomingStartedAtMs !== undefined
          ? Math.min(existing.started_at_ms, incomingStartedAtMs)
          : existing.started_at_ms
        : (incomingStartedAtMs ?? activeBoundStartedAt ?? now);

      const endedAtMs = existing
        ? existing.ended_at_ms !== null
          ? params.endedAtMs !== undefined && Number.isFinite(params.endedAtMs)
            ? Math.max(existing.ended_at_ms, params.endedAtMs)
            : existing.ended_at_ms
          : incomingEndedAtMs
        : incomingEndedAtMs;

      const computedDuration =
        incomingDurationMs !== undefined
          ? incomingDurationMs
          : Math.max(0, endedAtMs - startedAtMs);
      const durationMs = existing
        ? Math.max(existing.duration_ms ?? 0, computedDuration)
        : computedDuration;

      const autoSummary =
        turns.length > 0
          ? `Voice call (${turns.length} turn${turns.length === 1 ? '' : 's'})`
          : `Voice call (${Math.max(1, Math.round(durationMs / 1000))}s)`;
      const existingSummary = existing?.summary?.trim() || undefined;
      const summary =
        incomingSummary ??
        (existingSummary && !isAutoVoiceSummary(existingSummary) ? existingSummary : autoSummary);

      const existingTranscript = existing?.receipt_entry_id
        ? this.db.getTranscriptEntry(params.agentId, existing.receipt_entry_id)
        : null;
      const existingEndingRaw =
        existingTranscript && typeof (existingTranscript as Record<string, unknown>).ending === 'string'
          ? ((existingTranscript as Record<string, unknown>).ending as string)
          : undefined;
      const ending = incomingEnding ?? existingEndingRaw;

      const entryId = existingTranscript?.id ?? existing?.receipt_entry_id ?? `vcall-rcpt-${uuid().slice(0, 12)}`;
      const callPayload: Record<string, unknown> = {
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns,
        summary,
        ...(ending ? { ending } : {}),
      };
      const baseReceipt = {
        kind: 'voice-call' as const,
        id: entryId,
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns,
        summary,
        ...(ending ? { ending } : {}),
        call: callPayload,
        message: {
          type: 'voice-call-receipt' as const,
          ...callPayload,
        },
        timestampMs: existingTranscript?.timestampMs ?? endedAtMs,
      };

      const receiptEntry = existingTranscript
        ? this.db.updateTranscriptEntry(params.agentId, {
            ...existingTranscript,
            ...baseReceipt,
            seq: existingTranscript.seq,
          })
        : this.db.appendTranscriptEntry(params.agentId, baseReceipt);
      const eventType: 'appended' | 'updated' = existingTranscript ? 'updated' : 'appended';

      this.db.db
        .prepare(
          `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             started_at_ms = excluded.started_at_ms,
             ended_at_ms = excluded.ended_at_ms,
             duration_ms = excluded.duration_ms,
             status = 'completed',
             turns_json = excluded.turns_json,
             summary = excluded.summary,
             receipt_entry_id = excluded.receipt_entry_id`,
        )
        .run(
          callId,
          params.agentId,
          existing?.user_id ?? params.userId,
          startedAtMs,
          endedAtMs,
          durationMs,
          JSON.stringify(turns),
          summary,
          entryId,
          existing?.created_at_ms ?? now,
        );

      const updated = this.db.updateAgentFields(params.agentId, { lastActivityAtMs: endedAtMs });
      return {
        callId,
        entryId,
        deduplicated: Boolean(existing),
        receiptEntry,
        eventType,
        updated,
      };
    });

    const result = tx();
    const agent = this.db.getAgentRecord(params.agentId);
    const ownerUserId = agent?.ownerUserId ?? params.userId;

    this.bus?.publish(
      'transcript',
      { type: result.eventType, agentId: params.agentId, entry: result.receiptEntry },
      { ownerUserId, agentId: params.agentId },
    );
    if (result.updated) {
      this.bus?.publish(
        'agent-upserted',
        { activeAgentId: params.agentId, agent: this.db.toAgentSummary(result.updated, false) },
        { ownerUserId: result.updated.ownerUserId, agentId: params.agentId },
      );
    }

    return { ok: true, callId: result.callId, entryId: result.entryId, deduplicated: result.deduplicated };
  }

  /* --------------------------- Realtime WebSocket --------------------------- */

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (originHeader && !resolveAllowedCorsOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const protoHeader = req.headers['sec-websocket-protocol'] ?? '';
    const protocols = protoHeader
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const secretProto = protocols.find((p) => p.startsWith('xai-client-secret.'));
    if (!secretProto) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const secret = secretProto.slice('xai-client-secret.'.length);
    const session = this.pending.get(secret);
    if (!session || session.expiresAtMs <= Date.now()) {
      this.pending.delete(secret);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.pending.delete(secret);

    const deviceKey = session.deviceId ?? session.userId;
    const existingCall = this.activeCallsByDevice.get(deviceKey);
    if (existingCall) {
      this.activeCallsByDevice.delete(deviceKey);
      try {
        existingCall.ws.close(1012, 'replaced by reconnect');
      } catch {
        // ignore
      }
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onConnected(ws, session, deviceKey, secretProto);
    });
  }

  notifyMainThreadEvent(notice: {
    agentId: string;
    userId: string;
    kind: 'approval-needed' | 'task-completed';
    summary: string;
  }): void {
    const active = this.activeCallsByAgent.get(notice.agentId);
    if (!active || active.userId !== notice.userId || active.ws.readyState !== active.ws.OPEN) {
      return;
    }
    active.onMainThreadNotice?.({ kind: notice.kind, summary: notice.summary });
  }

  private isDemoVoiceMode(agentId: string): boolean {
    if (!this.kernel) return true;
    const maybe = this.kernel as { isDemoVoiceRoute?: (id: string) => boolean };
    if (typeof maybe.isDemoVoiceRoute === 'function') {
      return maybe.isDemoVoiceRoute(agentId);
    }
    return this.kernel.isDemoLlmMode();
  }

  private async speakSystemNotice(
    session: PendingVoiceSession,
    activeCall: ActiveAgentCall,
    sendEvent: (type: string, payload?: Record<string, unknown>) => void,
    spokenText: string,
    callTurns: VoiceCallTurnRecord[],
    setActiveResponse?: (
      resp: {
        respId: string;
        outItemId: string;
        cancelled: boolean;
        completed: boolean;
        abortController: AbortController;
      } | null,
    ) => void,
    onAssistantSpoken?: (text: string) => void,
  ): Promise<void> {
    const text = spokenText.trim();
    if (!text) return;
    const respId = `resp-notice-${uuid().slice(0, 8)}`;
    const outItemId = `out-${respId}`;
    const respState = {
      respId,
      outItemId,
      cancelled: false,
      completed: false,
      abortController: new AbortController(),
    };
    setActiveResponse?.(respState);
    if (respState.cancelled || respState.abortController.signal.aborted) return;

    sendEvent('response.created', { response: { id: respId, status: 'in_progress' } });
    sendEvent('response.output_item.added', { item: { id: outItemId, role: 'assistant' } });
    sendEvent('response.audio_transcript.delta', { response_id: respId, item_id: outItemId, delta: text });

    const speakable = stripMarkdownForSpeech(text);
    if (speakable && !respState.cancelled && !respState.abortController.signal.aborted) {
      const synth = await synthesizeSpeechAudio({
        text: speakable,
        voice: activeCall.voice.voiceId,
        speed: activeCall.voice.speed,
        signal: respState.abortController.signal,
        dataDir: this.db.dataDir,
        fetchImpl: this.fetchImpl,
      });
      if (!respState.cancelled && !respState.abortController.signal.aborted && synth.buffer.length > 0) {
        if (!synth.isFallback && !isValidWavBuffer(synth.buffer)) {
          sendEvent('response.audio.mp3', {
            response_id: respId,
            item_id: outItemId,
            chunk_index: 0,
            is_chunk: true,
            audio: synth.buffer.toString('base64'),
            mimeType: synth.contentType,
          });
        } else if (!synth.isFallback || this.isDemoVoiceMode(session.agentId)) {
          const botPcm = isValidWavBuffer(synth.buffer)
            ? synth.buffer.subarray(44)
            : synthesizeDemoWav(speakable, activeCall.voice).pcm;
          const chunkBytes = 4800;
          for (let off = 0; off < botPcm.length; off += chunkBytes) {
            if (respState.cancelled || respState.abortController.signal.aborted) break;
            sendEvent('response.audio.delta', {
              response_id: respId,
              item_id: outItemId,
              delta: botPcm.subarray(off, Math.min(botPcm.length, off + chunkBytes)).toString('base64'),
            });
          }
        }
      }
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      setActiveResponse?.(null);
      return;
    }

    respState.completed = true;
    callTurns.push({ speaker: 'assistant', text, timestampMs: Date.now(), hasCachedAudio: false });
    onAssistantSpoken?.(text);
    sendEvent('response.audio_transcript.done', { response_id: respId, item_id: outItemId, transcript: text });
    sendEvent('response.audio.done', { response_id: respId });
    sendEvent('response.playback.done', { response_id: respId, item_id: outItemId });
    sendEvent('response.done', { response: { id: respId, status: 'completed' } });
    setActiveResponse?.(null);
  }

  private onConnected(ws: WebSocket, session: PendingVoiceSession, deviceKey: string, _proto: string): void {
    const callId = session.callId || `vcall-${uuid().slice(0, 12)}`;
    const startedAt = Date.now();
    const activeCall: ActiveAgentCall = {
      callId,
      agentId: session.agentId,
      userId: session.userId,
      startedAt,
      ws,
      voice: session.voice,
      onTransferred: (nextId) => {
        session.agentId = nextId;
      },
    };
    this.activeCallsByDevice.set(deviceKey, { callId, agentId: session.agentId, startedAt, ws });
    this.activeCallsByAgent.set(session.agentId, activeCall);

    const sendEvent = (type: string, payload: Record<string, unknown> = {}) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ event_id: uuid(), type, ...payload }));
      }
    };

    let vadConfig: VoiceVadConfig = {
      vadEnabled: true,
      speechThreshold: DEFAULT_VAD_SPEECH_THRESHOLD,
      silenceThreshold: DEFAULT_VAD_SILENCE_THRESHOLD,
      onsetMs: DEFAULT_VAD_ONSET_MS,
      silenceMs: DEFAULT_VAD_SILENCE_MS,
    };

    const formatTurnDetection = () =>
      vadConfig.vadEnabled
        ? {
            type: 'server_vad',
            threshold: vadConfig.speechThreshold,
            silence_threshold: vadConfig.silenceThreshold,
            onset_ms: vadConfig.onsetMs,
            silence_duration_ms: vadConfig.silenceMs,
          }
        : null;

    sendEvent('session.created', {
      session: {
        id: callId,
        callId,
        voice: activeCall.voice.voiceId,
        speed: activeCall.voice.speed,
        ...(activeCall.voice.language ? { language: activeCall.voice.language } : {}),
        audio: {
          input: { format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
          output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE } },
        },
        turn_detection: formatTurnDetection(),
        capabilities: {
          offerTransfer: true,
          offerCancelTask: true,
          liveScreenVision: true,
        },
      },
    });
    sendEvent('conversation.created', { conversation: { id: `conv-${session.agentId}` } });

    const MAX_VISION_BUFFER = 2;
    const VISION_TTL_MS = 90_000;
    const MAX_VISION_IMAGE_BASE64_LEN = 2_000_000; // ~1.5 MB decoded
    const visionBuffer: Array<{ mimeType: string; base64: string; capturedAtMs: number }> = [];
    let latestVisionNote: { text: string; capturedAtMs: number } | null = null;

    const getFreshVisionContext = (): { images: Array<{ mimeType: string; base64: string }>; note?: string } | undefined => {
      const cutoff = Date.now() - VISION_TTL_MS;
      while (visionBuffer.length > 0 && visionBuffer[0]!.capturedAtMs < cutoff) {
        visionBuffer.shift();
      }
      if (latestVisionNote && latestVisionNote.capturedAtMs < cutoff) {
        latestVisionNote = null;
      }
      const images = visionBuffer.map(({ mimeType, base64 }) => ({ mimeType, base64 }));
      const note = latestVisionNote?.text;
      if (images.length === 0 && !note) return undefined;
      return { images, ...(note ? { note } : {}) };
    };

    let speechChunks = 0;
    let userPcmBuffers: Buffer[] = [];
    let userPcmBytes = 0;
    let preRollFrames: Buffer[] = [];
    const PRE_ROLL_FRAMES = 18; // 360ms pre-onset ring buffer at 20ms/frame
    const POST_PLAYBACK_ECHO_COOLDOWN_MS = 350;
    const ECHO_FILTER_WINDOW_MS = 18_000;
    const MAX_USER_PCM_BYTES = 6000 * VAD_FRAME_BYTES;
    let postPlaybackCooldownUntilMs = 0;
    let lastAssistantEchoContext: { text: string; atMs: number } | null = null;
    let inSpeech = false;
    let speechAccumMs = 0;
    let silenceAccumMs = 0;
    let candidateStartMs = 0;
    let totalBufferMs = 0;
    let turnCounter = 1;
    let currentTurnItemId = `item-${callId}-${turnCounter}`;
    let pendingAutoCommitDedup = false;
    let lastAutoCommittedItemId: string | null = null;
    let activeResponse: {
      respId: string;
      outItemId: string;
      cancelled: boolean;
      completed: boolean;
      abortController: AbortController;
    } | null = null;

    const callTurns: VoiceCallTurnRecord[] = [];
    let closedHandled = false;
    let turnQueue: Promise<void> = Promise.resolve();

    const resetTurnAudioState = () => {
      speechChunks = 0;
      userPcmBuffers = [];
      userPcmBytes = 0;
      preRollFrames = [];
      inSpeech = false;
      speechAccumMs = 0;
      silenceAccumMs = 0;
      candidateStartMs = 0;
      totalBufferMs = 0;
    };

    const cancelActiveResponse = () => {
      if (activeResponse && !activeResponse.cancelled && !activeResponse.completed) {
        activeResponse.cancelled = true;
        activeResponse.abortController.abort();
        sendEvent('response.cancelled', { response_id: activeResponse.respId });
        return true;
      }
      return false;
    };

    const enqueueTurn = (itemId: string, userText: string, userPcm: Buffer | null) => {
      turnQueue = turnQueue
        .then(() =>
          this.processVoiceTurn(
            session,
            activeCall,
            sendEvent,
            itemId,
            userText,
            userPcm,
            callTurns,
            (next) => {
              activeResponse = next;
            },
            {
              getRecentAssistantEcho: () =>
                lastAssistantEchoContext && Date.now() - lastAssistantEchoContext.atMs <= ECHO_FILTER_WINDOW_MS
                  ? lastAssistantEchoContext.text
                  : null,
              onAssistantSpoken: (spokenText: string) => {
                if (spokenText.trim()) {
                  lastAssistantEchoContext = { text: spokenText.trim(), atMs: Date.now() };
                }
              },
              getVisionContext: () => getFreshVisionContext(),
            },
          ),
        )
        .catch((err) => {
          sendEvent('error', {
            error: {
              type: 'server_error',
              code: 'voice_turn_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        });
    };

    activeCall.onMainThreadNotice = (notice) => {
      const cleanSummary = notice.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
      sendEvent('voice.main_thread_update', {
        agentId: session.agentId,
        callId,
        kind: notice.kind,
        summary: cleanSummary,
        atMs: Date.now(),
      });
      const isZh = (activeCall.voice.language ?? '').toLowerCase().startsWith('zh') || /[\u4e00-\u9fff]/.test(cleanSummary);
      const spoken =
        notice.kind === 'approval-needed'
          ? isZh
            ? `后台任务需要你确认审批：${cleanSummary || '请查看聊天窗口中的审批卡片。'}`
            : `The background task needs your approval: ${cleanSummary || 'please check the approval card in chat.'}`
          : isZh
            ? `后台任务已经完成了：${cleanSummary}`
            : `The background task is done: ${cleanSummary}`;

      if (inSpeech || (activeResponse && !activeResponse.completed && !activeResponse.cancelled)) {
        callTurns.push({ speaker: 'assistant', text: spoken, timestampMs: Date.now(), hasCachedAudio: false });
        return;
      }
      turnQueue = turnQueue
        .then(() =>
          this.speakSystemNotice(
            session,
            activeCall,
            sendEvent,
            spoken,
            callTurns,
            (next) => {
              activeResponse = next;
            },
            (spokenText) => {
              if (spokenText.trim()) {
                lastAssistantEchoContext = { text: spokenText.trim(), atMs: Date.now() };
              }
            },
          ),
        )
        .catch(() => {
          // ignore notice TTS failure
        });
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendEvent('error', { error: { type: 'invalid_request_error', code: 'binary_not_allowed', message: 'Frames must be JSON text only' } });
        ws.close(1003, 'binary frame rejected');
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        sendEvent('error', { error: { type: 'invalid_request_error', code: 'invalid_json', message: 'Invalid JSON frame' } });
        return;
      }

      const type = String(msg.type ?? '');
      if (type === 'session.update') {
        const sObj = msg.session && typeof msg.session === 'object' ? (msg.session as Record<string, unknown>) : {};
        if (sObj.voice !== undefined || sObj.speed !== undefined || sObj.language !== undefined) {
          activeCall.voice = normalizeVoicePreference(
            {
              voiceId: typeof sObj.voice === 'string' ? sObj.voice : undefined,
              speed: sObj.speed,
              language: typeof sObj.language === 'string' ? sObj.language : undefined,
            },
            activeCall.voice,
          );
        }
        const previousVadConfig = vadConfig;
        vadConfig = resolveVadConfigUpdate(sObj, vadConfig);
        if (!vadConfig.vadEnabled) {
          inSpeech = false;
          speechAccumMs = 0;
          silenceAccumMs = 0;
        } else if (previousVadConfig.vadEnabled && previousVadConfig.silenceMs !== vadConfig.silenceMs) {
          silenceAccumMs = 0;
        }
        sendEvent('session.updated', {
          session: {
            ...sObj,
            id: callId,
            callId,
            voice: activeCall.voice.voiceId,
            speed: activeCall.voice.speed,
            ...(activeCall.voice.language ? { language: activeCall.voice.language } : {}),
            turn_detection: formatTurnDetection(),
          },
        });
      } else if (type === 'input_audio_buffer.append') {
        let chunk: Buffer | null = null;
        if (typeof msg.audio === 'string' && msg.audio.length > 0) {
          try {
            chunk = Buffer.from(msg.audio, 'base64');
          } catch {
            chunk = null;
          }
        }
        if (!chunk || chunk.length < 2) {
          speechChunks += 1;
          return;
        }
        for (let offset = 0; offset + 2 <= chunk.length; offset += VAD_FRAME_BYTES) {
          const end = Math.min(chunk.length, offset + VAD_FRAME_BYTES);
          const alignedEnd = end - ((end - offset) % 2);
          const frame = chunk.subarray(offset, alignedEnd);
          const sampleCount = Math.floor(frame.length / 2);
          if (sampleCount <= 0) continue;

          const frameMs = (sampleCount / SAMPLE_RATE) * 1000;
          totalBufferMs += frameMs;
          speechChunks += 1;

          if (!vadConfig.vadEnabled) {
            if (userPcmBytes + frame.length <= MAX_USER_PCM_BYTES) {
              userPcmBuffers.push(frame);
              userPcmBytes += frame.length;
            }
            continue;
          }
          if (Date.now() < postPlaybackCooldownUntilMs) {
            // Brief room-echo tail cooldown right after client confirms speaker playback drained.
            continue;
          }
          if (session.audioProcessing === 'legacy' && activeResponse && !activeResponse.completed && !activeResponse.cancelled) {
            // Half-duplex speaker echo guard matching legacy Host: ignore mic while Bot reply is active.
            continue;
          }

          if (inSpeech) {
            if (userPcmBytes + frame.length <= MAX_USER_PCM_BYTES) {
              userPcmBuffers.push(frame);
              userPcmBytes += frame.length;
            }
          } else {
            preRollFrames.push(frame);
            if (preRollFrames.length > PRE_ROLL_FRAMES) {
              preRollFrames.shift();
            }
          }

          const rms = computePcm16Rms(frame);
          const effectiveSilenceThreshold = Math.min(vadConfig.silenceThreshold, vadConfig.speechThreshold);
          if (rms >= vadConfig.speechThreshold) {
            pendingAutoCommitDedup = false;
            silenceAccumMs = 0;
            if (!inSpeech) {
              if (speechAccumMs === 0) {
                candidateStartMs = totalBufferMs - frameMs;
              }
              speechAccumMs += frameMs;
              if (speechAccumMs >= vadConfig.onsetMs) {
                inSpeech = true;
                userPcmBuffers = preRollFrames.slice();
                userPcmBytes = userPcmBuffers.reduce((acc, b) => acc + b.length, 0);
                preRollFrames = [];
                cancelActiveResponse();
                sendEvent('input_audio_buffer.speech_started', {
                  item_id: currentTurnItemId,
                  audio_start_ms: Math.round(candidateStartMs),
                });
              }
            }
          } else if (inSpeech && rms >= effectiveSilenceThreshold) {
            // Hysteresis band: gentle tail syllables / breaths keep the current turn alive
            silenceAccumMs = 0;
          } else {
            if (!inSpeech) {
              speechAccumMs = 0;
            } else {
              silenceAccumMs += frameMs;
              if (silenceAccumMs >= vadConfig.silenceMs) {
                const committedItemId = currentTurnItemId;
                const audioEndMs = Math.round(totalBufferMs);
                const userPcm = userPcmBuffers.length > 0 ? Buffer.concat(userPcmBuffers) : null;
                resetTurnAudioState();
                turnCounter += 1;
                currentTurnItemId = `item-${callId}-${turnCounter}`;
                pendingAutoCommitDedup = true;
                lastAutoCommittedItemId = committedItemId;
                sendEvent('input_audio_buffer.speech_stopped', {
                  item_id: committedItemId,
                  audio_end_ms: audioEndMs,
                });
                const userText = this.extractVoiceText(msg);
                enqueueTurn(committedItemId, userText, userPcm);
              }
            }
          }
        }
      } else if (type === 'input_audio_buffer.commit') {
        const reqItemId = typeof msg.item_id === 'string' && msg.item_id.trim() ? msg.item_id.trim() : '';
        if (
          (reqItemId && reqItemId === lastAutoCommittedItemId) ||
          (pendingAutoCommitDedup && !inSpeech && speechAccumMs === 0)
        ) {
          pendingAutoCommitDedup = false;
          return;
        }
        const itemId = reqItemId || `item-${uuid().slice(0, 8)}`;
        const audioEndMs = totalBufferMs > 0 ? Math.round(totalBufferMs) : speechChunks * 20;
        sendEvent('input_audio_buffer.speech_stopped', { item_id: itemId, audio_end_ms: audioEndMs });
        const committedFrames = userPcmBuffers.length > 0 ? userPcmBuffers : preRollFrames;
        const userPcm = committedFrames.length > 0 ? Buffer.concat(committedFrames) : null;
        resetTurnAudioState();
        pendingAutoCommitDedup = false;
        turnCounter += 1;
        currentTurnItemId = `item-${callId}-${turnCounter}`;
        const userText = this.extractVoiceText(msg);
        enqueueTurn(itemId, userText, userPcm);
      } else if (type === 'input_audio_buffer.clear') {
        resetTurnAudioState();
        pendingAutoCommitDedup = false;
        sendEvent('input_audio_buffer.cleared', {});
      } else if (type === 'conversation.item.create') {
        const item = msg.item && typeof msg.item === 'object' ? (msg.item as Record<string, unknown>) : null;
        const role = typeof item?.role === 'string' ? item.role : 'user';
        if (role !== 'user') return;
        const itemId = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `item-${uuid().slice(0, 8)}`;
        const userText = this.extractVoiceText(msg) || '语音对话输入';
        pendingAutoCommitDedup = false;
        enqueueTurn(itemId, userText, null);
      } else if (type === 'conversation.item.truncate') {
        const itemId = typeof msg.item_id === 'string' ? msg.item_id.trim() : '';
        const contentIndex =
          typeof msg.content_index === 'number' && Number.isFinite(msg.content_index)
            ? Math.max(0, Math.trunc(msg.content_index))
            : 0;
        const audioEndMs =
          typeof msg.audio_end_ms === 'number' && Number.isFinite(msg.audio_end_ms)
            ? Math.max(0, Math.round(msg.audio_end_ms))
            : 0;
        if (
          activeResponse &&
          !activeResponse.cancelled &&
          !activeResponse.completed &&
          (!itemId || activeResponse.outItemId === itemId)
        ) {
          activeResponse.cancelled = true;
          activeResponse.abortController.abort();
        }
        sendEvent('conversation.item.truncated', {
          item_id: itemId || activeResponse?.outItemId || '',
          content_index: contentIndex,
          audio_end_ms: audioEndMs,
        });
        postPlaybackCooldownUntilMs = 0;
      } else if (type === 'response.playback.done') {
        // Client confirmed speaker buffer drained: drop any speaker echo captured during playback
        // and apply a brief room-echo tail cooldown before resuming VAD capture.
        resetTurnAudioState();
        postPlaybackCooldownUntilMs = Date.now() + POST_PLAYBACK_ECHO_COOLDOWN_MS;
      } else if (type === 'response.cancel') {
        postPlaybackCooldownUntilMs = 0;
        if (!cancelActiveResponse()) {
          sendEvent('response.cancelled', {});
        }
      } else if (type === 'input_image.update') {
        const rawImage = typeof msg.image === 'string' ? msg.image.trim() : '';
        const rawNote = typeof msg.note === 'string' ? msg.note.trim().slice(0, 4000) : '';
        const atMs = Date.now();
        let acceptedImage = false;
        if (rawImage) {
          const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(rawImage);
          if (!match) {
            sendEvent('error', {
              error: { type: 'invalid_request_error', code: 'invalid_image', message: 'image must be a base64 data URL (jpeg/png/webp)' },
            });
            return;
          }
          const mimeRaw = match[1]!.toLowerCase();
          const mimeType = mimeRaw === 'image/jpg' ? 'image/jpeg' : mimeRaw;
          const base64 = match[2]!;
          if (base64.length > MAX_VISION_IMAGE_BASE64_LEN) {
            sendEvent('error', {
              error: { type: 'invalid_request_error', code: 'image_too_large', message: 'vision frame exceeds 1.5MB limit' },
            });
            return;
          }
          visionBuffer.push({ mimeType, base64, capturedAtMs: atMs });
          while (visionBuffer.length > MAX_VISION_BUFFER) {
            visionBuffer.shift();
          }
          acceptedImage = true;
        }
        if (rawNote) {
          latestVisionNote = { text: rawNote, capturedAtMs: atMs };
        }
        sendEvent('input_image.accepted', {
          bufferedCount: visionBuffer.length,
          hasNote: Boolean(rawNote),
          acceptedImage,
          atMs,
        });
        if (msg.triggerTurn === true && (acceptedImage || rawNote)) {
          enqueueTurn(
            `img-${callId}-${turnCounter++}`,
            rawNote || 'A picture of what the caller just picked on their screen.',
            null,
          );
        }
      } else if (type === 'voice.cancel_task' || type === 'cancel_task') {
        const agentRecord = this.db.getAgentRecord(session.agentId);
        const caller = this.db.getUserById(session.userId);
        if (!agentRecord || (caller?.role !== 'admin' && agentRecord.ownerUserId !== session.userId)) {
          sendEvent('error', { error: { type: 'invalid_request_error', code: 'forbidden_agent', message: 'access denied to agent' } });
          return;
        }
        let cancelled = false;
        if (this.kernel) {
          const res = this.kernel.interruptAgentRun(session.agentId);
          cancelled = Boolean(res?.accepted);
        }
        if (msg.cancelVoiceResponse === true) {
          cancelActiveResponse();
        }
        sendEvent('voice.task_cancelled', {
          agentId: session.agentId,
          cancelled,
          ...(typeof msg.reason === 'string' && msg.reason.trim() ? { reason: msg.reason.trim() } : {}),
          atMs: Date.now(),
        });
      } else if (type === 'voice.transfer' || type === 'transfer_the_call') {
        const toAgentId = typeof msg.toAgentId === 'string' ? msg.toAgentId.trim() : '';
        if (!toAgentId) {
          sendEvent('error', { error: { type: 'invalid_request_error', code: 'missing_target', message: 'toAgentId required' } });
          return;
        }
        const targetAgent = this.db.getAgentRecord(toAgentId);
        const caller = this.db.getUserById(session.userId);
        if (!targetAgent || (caller?.role !== 'admin' && targetAgent.ownerUserId !== session.userId)) {
          sendEvent('error', { error: { type: 'invalid_request_error', code: 'forbidden_target', message: 'access denied to target agent' } });
          return;
        }
        const transferred = this.transferActiveCall({
          callId,
          userId: session.userId,
          fromAgentId: session.agentId,
          toAgentId,
          reason: typeof msg.reason === 'string' ? msg.reason : undefined,
          turns: callTurns,
        });
        session.agentId = toAgentId;
        void transferred;
      } else if (type === 'session.close') {
        ws.close(1000, 'session closed');
      }
    });

    ws.on('close', () => {
      if (closedHandled) return;
      closedHandled = true;
      if (activeResponse && !activeResponse.completed) {
        activeResponse.cancelled = true;
        activeResponse.abortController.abort();
      }
      const cur = this.activeCallsByDevice.get(deviceKey);
      if (cur?.callId === callId) this.activeCallsByDevice.delete(deviceKey);
      const ag = this.activeCallsByAgent.get(session.agentId);
      if (ag?.callId === callId) this.activeCallsByAgent.delete(session.agentId);

      const endedAtMs = Date.now();
      const durationMs = Math.max(0, endedAtMs - startedAt);
      if (callTurns.length > 0) {
        try {
          if (this.db.getAgentRecord(session.agentId)) {
            this.recordVoiceCall({
              agentId: session.agentId,
              userId: session.userId,
              callId,
              startedAtMs: startedAt,
              endedAtMs,
              durationMs,
              turns: callTurns,
            });
          }
        } catch {
          // ignore if DB already closed during shutdown
        }
      }
      void this.kernel;
    });
  }

  transferCallForAgent(params: {
    fromAgentId: string;
    userId: string;
    toAgentId?: string;
    toAgentName?: string;
    reason?: string;
  }): {
    ok: boolean;
    error?: string;
    callId?: string;
    fromAgentId?: string;
    toAgentId?: string;
    toAgentName?: string;
    handoffGreeting?: string;
  } {
    const active = this.activeCallsByAgent.get(params.fromAgentId);
    if (!active) {
      return { ok: false, error: 'No active voice call for this bot' };
    }
    const candidates = this.db
      .listAgentRecordsForUser(params.userId, 'member')
      .filter((a) => !a.isGroup);
    const idNeedle = typeof params.toAgentId === 'string' ? params.toAgentId.trim() : '';
    const nameNeedle = typeof params.toAgentName === 'string' ? params.toAgentName.trim().toLowerCase() : '';
    const target = idNeedle
      ? candidates.find((a) => a.id === idNeedle)
      : nameNeedle
        ? candidates.find((a) => a.name.toLowerCase() === nameNeedle)
        : undefined;
    if (!target) {
      return { ok: false, error: `Target bot not found: ${idNeedle || params.toAgentName || '(empty)'}` };
    }
    if (target.id === params.fromAgentId) {
      return { ok: false, error: 'Cannot transfer a voice call to the same bot' };
    }
    const out = this.transferActiveCall({
      callId: active.callId,
      userId: params.userId,
      fromAgentId: params.fromAgentId,
      toAgentId: target.id,
      toAgentName: target.name,
      reason: params.reason,
    });
    return {
      ok: true,
      callId: active.callId,
      fromAgentId: params.fromAgentId,
      toAgentId: target.id,
      toAgentName: target.name,
      handoffGreeting: out.handoffGreeting,
    };
  }

  private extractVoiceText(msg: Record<string, unknown>): string {
    const item = msg.item && typeof msg.item === 'object' ? (msg.item as Record<string, unknown>) : null;
    if (item) {
      if (Array.isArray(item.content)) {
        const parts: string[] = [];
        for (const part of item.content) {
          if (typeof part === 'string' && part.trim()) {
            parts.push(part.trim());
          } else if (part && typeof part === 'object') {
            const p = part as Record<string, unknown>;
            const txt =
              typeof p.text === 'string'
                ? p.text.trim()
                : typeof p.transcript === 'string'
                  ? p.transcript.trim()
                  : '';
            if (txt) parts.push(txt);
          }
        }
        if (parts.length > 0) return parts.join(' ').trim();
      }
      if (typeof item.content === 'string' && item.content.trim()) return item.content.trim();
      if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
      if (typeof item.transcript === 'string' && item.transcript.trim()) return item.transcript.trim();
    }
    if (typeof msg.text === 'string' && msg.text.trim()) return msg.text.trim();
    if (typeof msg.transcript === 'string' && msg.transcript.trim()) return msg.transcript.trim();
    return '';
  }

  private buildVoiceReply(botName: string, userText: string): string {
    const trimmed = userText.trim();
    const isChinese = /[\u4e00-\u9fff]/.test(trimmed);
    const lower = trimmed.toLowerCase();
    if (isChinese) {
      if (/你好|嗨|在吗|哈喽/.test(trimmed)) {
        return `你好！我是 ${botName}，语音通话已接通，有什么我可以帮你的？`;
      }
      if (/总结|汇总|进度|状态/.test(trimmed)) {
        return `收到，${botName} 正在为你整理「${trimmed.slice(0, 60)}」的最新进度与要点，稍后也可以在聊天记录里查看完整内容。`;
      }
      if (/帮我|请问|怎么|为什么|\?|？/.test(trimmed)) {
        return `好的，${botName} 已经听到你的问题：「${trimmed.slice(0, 80)}」。我已记录到对话中，马上按这个方向为你处理。`;
      }
      return `${botName} 已收到你的语音消息：「${trimmed.slice(0, 80)}」，已同步保存到对话记录中，需要我继续展开吗？`;
    }
    if (/\b(hi|hello|hey)\b/.test(lower)) {
      return `Hi! This is ${botName} on live voice — I heard you clearly. How can I help?`;
    }
    if (/\b(status|summary|summarize|progress)\b/.test(lower)) {
      return `${botName} here — I've noted your request about "${trimmed.slice(0, 80)}" and synced it to our chat transcript.`;
    }
    return `${botName} heard you: "${trimmed.slice(0, 80)}". I've logged this turn in our conversation — let me know what you'd like to do next.`;
  }

  private async processVoiceTurn(
    session: PendingVoiceSession,
    activeCall: ActiveAgentCall,
    sendEvent: (type: string, payload?: Record<string, unknown>) => void,
    itemId: string,
    userText: string,
    userPcm: Buffer | null,
    callTurns: VoiceCallTurnRecord[],
    setActiveResponse?: (
      resp: {
        respId: string;
        outItemId: string;
        cancelled: boolean;
        completed: boolean;
        abortController: AbortController;
      } | null,
    ) => void,
    echoHooks?: {
      getRecentAssistantEcho: () => string | null;
      onAssistantSpoken: (text: string) => void;
      getVisionContext?: () => { images: Array<{ mimeType: string; base64: string }>; note?: string } | undefined;
    },
  ): Promise<void> {
    const now = Date.now();
    const agent = this.db.getAgentRecord(session.agentId);
    const botName = agent?.name ?? 'RokBot';
    const ownerUserId = agent?.ownerUserId ?? session.userId;

    let resolvedUserText = userText.trim();
    let userWav: Buffer | null = null;
    let sttDroppedAsEcho = false;
    let sttErrorDetail: string | undefined;
    if (userPcm && userPcm.length > 0) {
      userWav = encodePcm16ToWav(userPcm, SAMPLE_RATE, 1);
      if (!resolvedUserText) {
        const stt = await transcribeAudio(this.db.dataDir, {
          audio: userWav,
          mimeType: 'audio/wav',
          filename: 'voice-turn.wav',
          language: activeCall.voice.language,
          fetchImpl: this.fetchImpl,
          onError: (err) => {
            sttErrorDetail = err;
          },
        });
        if (stt?.text) {
          const recentBotText = echoHooks?.getRecentAssistantEcho() ?? null;
          if (recentBotText) {
            const cleaned = stripAssistantEchoFromTranscript(stt.text, recentBotText);
            if (!cleaned) {
              sttDroppedAsEcho = true;
            } else {
              resolvedUserText = cleaned;
            }
          } else {
            resolvedUserText = stt.text;
          }
        }
      }
    }
    if (sttDroppedAsEcho) {
      // Pure speaker self-echo transcribed from playback; ignore silently without triggering a self-reply.
      return;
    }
    if (!resolvedUserText) {
      // Fail closed when real audio PCM was submitted in non-demo mode and STT produced nothing
      if (userPcm && userPcm.length > 0 && !this.isDemoVoiceMode(session.agentId)) {
        const sttMsg = sttErrorDetail
          ? `Speech transcription failed: ${sttErrorDetail}`
          : 'Speech transcription failed or STT provider is unconfigured';
        sendEvent('error', {
          error: {
            type: 'server_error',
            code: 'stt_unavailable',
            message: sttMsg,
          },
          code: 'stt_unavailable',
          message: sttMsg,
        });
        return;
      }
      resolvedUserText = '语音对话输入';
    }

    let userCached = false;
    if (userWav) {
      userCached = this.cacheTurnWav(session.agentId, 'user', resolvedUserText, userWav);
    }

    const respId = `resp-${uuid().slice(0, 8)}`;
    const outItemId = `out-${respId}`;
    const respState = {
      respId,
      outItemId,
      cancelled: false,
      completed: false,
      abortController: new AbortController(),
    };
    setActiveResponse?.(respState);

    if (respState.cancelled || respState.abortController.signal.aborted) {
      return;
    }

    // Emit user STT completion + response header immediately so client subtitles stream live from token #1
    sendEvent('conversation.item.input_audio_transcription.completed', { item_id: itemId, transcript: resolvedUserText });
    sendEvent('response.created', { response: { id: respId, status: 'in_progress' } });
    sendEvent('response.output_item.added', { item: { id: outItemId, role: 'assistant' } });

    const isDemoMode = this.isDemoVoiceMode(session.agentId);
    const chunker = new VoiceSentenceChunker();
    const pcmCoalescer = new PcmStreamCoalescer();
    let streamedReplySoFar = '';
    let turnRecorded = false;
    let chunkIndex = 0;
    let emittedAnyAudioChunk = false;
    let ttsErrorDetail: string | undefined;
    let ttsErrorEmitted = false;
    const mp3CacheChunks: Buffer[] = [];
    const pcmCacheChunks: Buffer[] = [];

    const emitPcmBuffers = (buffers: Buffer[]) => {
      for (const pcm of buffers) {
        if (respState.cancelled || respState.abortController.signal.aborted || pcm.length === 0) return;
        pcmCacheChunks.push(pcm);
        sendEvent('response.audio.delta', {
          response_id: respId,
          item_id: outItemId,
          delta: pcm.toString('base64'),
        });
      }
    };

    const recordInterruptedTurn = () => {
      if (turnRecorded) return;
      turnRecorded = true;
      callTurns.push({ speaker: 'user', text: resolvedUserText, timestampMs: now, hasCachedAudio: userCached });
      const partial = streamedReplySoFar.trim();
      if (partial) {
        echoHooks?.onAssistantSpoken(partial);
        callTurns.push({
          speaker: 'assistant',
          text: `${partial} [interrupted]`,
          timestampMs: now + 5,
          hasCachedAudio: false,
        });
      }
    };

    const emitTtsUnavailableIfNeeded = () => {
      if (
        ttsErrorEmitted ||
        emittedAnyAudioChunk ||
        isDemoMode ||
        respState.cancelled ||
        respState.abortController.signal.aborted
      ) {
        return;
      }
      ttsErrorEmitted = true;
      const ttsMsg = ttsErrorDetail
        ? `Text-to-speech failed: ${ttsErrorDetail}`
        : 'Text-to-speech synthesis failed or TTS provider is unavailable';
      sendEvent('error', {
        error: {
          type: 'server_error',
          code: 'tts_unavailable',
          message: ttsMsg,
        },
        code: 'tts_unavailable',
        message: ttsMsg,
      });
    };

    const pipeline = createVoiceSynthesisPipeline<VoiceTtsStreamChunk>({
      prefetch: 1,
      signal: respState.abortController.signal,
      synthesize: (text, sig) =>
        synthesizeSpeechStreamAudio({
          text,
          voice: activeCall.voice.voiceId,
          speed: activeCall.voice.speed,
          signal: sig,
          dataDir: this.db.dataDir,
          fetchImpl: this.fetchImpl,
          allowDemoFallback: isDemoMode,
          onError: (err) => {
            ttsErrorDetail = err;
          },
        }),
      onChunk: (chunk) => {
        if (respState.cancelled || respState.abortController.signal.aborted) return;
        if (chunk.kind === 'pcm') {
          if (chunk.data.length === 0) return;
          emittedAnyAudioChunk = true;
          emitPcmBuffers(pcmCoalescer.push(chunk.data));
        } else if (chunk.data.length > 0) {
          emittedAnyAudioChunk = true;
          if (chunk.contentType.includes('mpeg')) {
            mp3CacheChunks.push(chunk.data);
          }
          sendEvent('response.audio.mp3', {
            response_id: respId,
            item_id: outItemId,
            chunk_index: chunkIndex++,
            is_chunk: true,
            audio: chunk.data.toString('base64'),
            mimeType: chunk.contentType,
          });
        }
      },
    });

    const enqueueSpeakableSegment = (rawSegment: string) => {
      if (respState.cancelled || respState.abortController.signal.aborted) return;
      const speakable = stripMarkdownForSpeech(rawSegment);
      if (!speakable) return;
      pipeline.push(speakable);
    };

    const feedTextDelta = (delta: string) => {
      if (!delta || respState.cancelled || respState.abortController.signal.aborted) return;
      streamedReplySoFar += delta;
      sendEvent('response.audio_transcript.delta', { response_id: respId, item_id: outItemId, delta });
      for (const seg of chunker.push(delta)) {
        enqueueSpeakableSegment(seg);
      }
    };

    let replyText = '';
    if (!isDemoMode && this.kernel) {
      const visionContext = echoHooks?.getVisionContext?.();
      const llmRes = (await this.kernel.streamVoiceTurn(
        session.agentId,
        ownerUserId,
        resolvedUserText,
        (delta) => feedTextDelta(delta),
        respState.abortController.signal,
        callTurns,
        visionContext,
      )) as { text: string; ok: boolean; error?: string; errorCode?: string };

      if (respState.cancelled || respState.abortController.signal.aborted) {
        await pipeline.finish().catch(() => {});
        recordInterruptedTurn();
        return;
      }

      if (!llmRes.ok || !llmRes.text.trim()) {
        await pipeline.finish().catch(() => {});
        const errCode = llmRes.errorCode || 'voice_llm_failed';
        const errMsg = llmRes.error || 'Voice model returned an empty reply.';
        sendEvent('error', {
          error: {
            type: 'server_error',
            code: errCode,
            message: errMsg,
          },
          code: errCode,
          message: errMsg,
        });
        sendEvent('response.done', { response: { id: respId, status: 'failed' } });
        setActiveResponse?.(null);
        return;
      }
      replyText = llmRes.text;
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      await pipeline.finish().catch(() => {});
      recordInterruptedTurn();
      return;
    }

    if (!replyText) {
      replyText = this.buildVoiceReply(botName, resolvedUserText);
      feedTextDelta(replyText);
    }

    if (!respState.cancelled && !respState.abortController.signal.aborted) {
      for (const seg of chunker.flush()) {
        enqueueSpeakableSegment(seg);
      }
    }

    await pipeline.finish().catch((err) => {
      if (!ttsErrorDetail) {
        ttsErrorDetail = err instanceof Error ? err.message : String(err);
      }
    });

    if (!respState.cancelled && !respState.abortController.signal.aborted) {
      emitPcmBuffers(pcmCoalescer.flush());
      if (ttsErrorDetail || !emittedAnyAudioChunk) {
        emitTtsUnavailableIfNeeded();
      }
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      recordInterruptedTurn();
      return;
    }

    const botTurnRecord: VoiceCallTurnRecord = {
      speaker: 'assistant',
      text: replyText,
      timestampMs: now + 5,
      hasCachedAudio: false,
    };

    if (mp3CacheChunks.length > 0 && pcmCacheChunks.length === 0) {
      const normalizedMp3 = Buffer.concat(
        mp3CacheChunks.map((chunk, idx) => (idx === 0 ? chunk : stripId3v2Header(chunk))),
      );
      botTurnRecord.hasCachedAudio = this.cacheTurnAudio(
        session.agentId,
        'assistant',
        replyText,
        normalizedMp3,
        'audio/mpeg',
      );
    } else if (pcmCacheChunks.length > 0) {
      const combinedWav = encodePcm16ToWav(Buffer.concat(pcmCacheChunks), SAMPLE_RATE, 1);
      botTurnRecord.hasCachedAudio = this.cacheTurnWav(session.agentId, 'assistant', replyText, combinedWav);
    }

    if (!turnRecorded) {
      turnRecorded = true;
      callTurns.push(
        { speaker: 'user', text: resolvedUserText, timestampMs: now, hasCachedAudio: userCached },
        botTurnRecord,
      );
    }

    const updated = this.db.updateAgentFields(session.agentId, {
      lastActivityAtMs: now + 5,
    });

    if (updated) {
      this.bus?.publish(
        'agent-upserted',
        { activeAgentId: session.agentId, agent: this.db.toAgentSummary(updated, false) },
        { ownerUserId: updated.ownerUserId, agentId: session.agentId },
      );
    }

    if (respState.cancelled || respState.abortController.signal.aborted) {
      return;
    }

    respState.completed = true;
    echoHooks?.onAssistantSpoken(replyText);
    sendEvent('response.audio_transcript.done', { response_id: respId, item_id: outItemId, transcript: replyText });
    sendEvent('response.audio.done', { response_id: respId });
    sendEvent('response.playback.done', { response_id: respId, item_id: outItemId });
    sendEvent('response.done', { response: { id: respId, status: 'completed' } });
    setActiveResponse?.(null);
  }

  closeAll(): void {
    for (const c of this.activeCallsByDevice.values()) {
      c.ws.close(1001, 'server shutting down');
    }
    this.activeCallsByDevice.clear();
    this.activeCallsByAgent.clear();
    this.wss.close();
  }
}
