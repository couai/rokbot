import path from 'node:path';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import { resolveMediaProviderId } from '../media-provider-registry.js';
import { readVoiceConfig, type ExternalOAuthResolver, type VoiceFileConfig } from './config.js';
import {
  executeExternalFetchWithRetry,
  isResponseSizeLimitError,
  readBoundedExternalBuffer,
  readBoundedExternalJson,
} from './http.js';
import {
  extractJsonAudioPayload,
  normalizeAudioMimeType,
  streamRawAudioResponse,
  streamTtsResponseToChunks,
  validateTtsAudioPayload,
  type VoiceTtsStreamChunk,
} from './tts-audio.js';
import {
  fetchTtsWithSmartFallback,
  resolveTtsRequestParams,
  type ResolvedTtsRequestParams,
  type TtsStreamFormat,
} from './tts-request.js';

const MAX_TTS_JSON_BYTES = 16 * 1024 * 1024;
const MAX_TTS_AUDIO_BYTES = 32 * 1024 * 1024;

const providerStreamFormatCache = new Map<string, TtsStreamFormat>();
const UNHEALTHY_TTS_COOLDOWN_MS = 45_000;
const unhealthyTtsUntil = new Map<string, number>();

export function clearTtsStreamFormatCache(): void {
  providerStreamFormatCache.clear();
  unhealthyTtsUntil.clear();
}

function getPreferredStreamFormats(params: ResolvedTtsRequestParams): TtsStreamFormat[] {
  if (params.isVolcengine) return ['pcm'];
  const cached = providerStreamFormatCache.get(params.providerKey);
  if (params.isElevenLabs) return cached === 'mp3' ? ['mp3'] : ['pcm', 'mp3'];
  if (params.isOpenRouterTts) {
    const allowed: TtsStreamFormat[] = params.isOpenRouterFish ? ['mp3', 'pcm'] : ['mp3', 'pcm', 'wav'];
    if (cached && allowed.includes(cached)) {
      return [cached, ...allowed.filter((f) => f !== cached)];
    }
    return allowed;
  }
  if (cached === 'mp3') return ['mp3'];
  if (cached === 'pcm') return ['pcm', 'mp3'];
  return ['wav', 'pcm', 'mp3'];
}

async function readTtsJsonSafe(resp: Response): Promise<unknown> {
  try {
    return await readBoundedExternalJson(resp, MAX_TTS_JSON_BYTES, 'TTS JSON response');
  } catch (err) {
    if (isResponseSizeLimitError(err)) throw err;
    return null;
  }
}

export async function synthesizeSpeechDirect(
  cfg: VoiceFileConfig,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
    retryOn5xx?: boolean;
  },
): Promise<
  | { ok: true; buffer: Buffer; contentType: string; voice: string; model: string }
  | { ok: false; error: string; status?: number }
> {
  const resolved = await resolveTtsRequestParams(cfg, opts);
  if (!resolved.ok) return resolved;
  const params = resolved.params;

  try {
    const { resp, detail, usedVoice } = await fetchTtsWithSmartFallback(params, 'mp3', {
      retryOn5xx: opts.retryOn5xx,
    });
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status: resp.status,
        error: detail ? `TTS HTTP ${resp.status}: ${detail}` : `TTS HTTP ${resp.status}`,
      };
    }
    const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
    const audioMediaHeader = (resp.headers.get('x-audio-media-type') ?? '').toLowerCase();
    if (rawCt.includes('application/json')) {
      const json = await readTtsJsonSafe(resp);
      const extracted = extractJsonAudioPayload(json);
      if (extracted?.kind === 'buffer') {
        const bufErr = validateTtsAudioPayload(extracted.buffer, extracted.contentType);
        if (bufErr) return { ok: false, error: bufErr };
        return {
          ok: true,
          buffer: extracted.buffer,
          contentType: extracted.contentType,
          voice: usedVoice,
          model: params.modelName,
        };
      }
      if (extracted?.kind === 'url') {
        const audioResp = await executeExternalFetchWithRetry(
          () => params.secondaryFetchFn(extracted.url, { method: 'GET', signal: params.signal }),
          { signal: params.signal, delaysMs: [350, 1000], retryOn5xx: true, retryOn429: true },
        );
        if (!audioResp.ok) {
          await audioResp.body?.cancel?.().catch(() => {});
          return { ok: false, status: audioResp.status, error: `Failed to download TTS audio URL (HTTP ${audioResp.status})` };
        }
        const dlBuf = await readBoundedExternalBuffer(audioResp, MAX_TTS_AUDIO_BYTES, 'TTS audio download');
        const dlCt = (audioResp.headers.get('content-type') ?? '').toLowerCase();
        const dlErr = validateTtsAudioPayload(dlBuf, dlCt);
        if (dlErr) return { ok: false, error: dlErr };
        return {
          ok: true,
          buffer: dlBuf,
          contentType: normalizeAudioMimeType(dlCt, 'audio/mpeg'),
          voice: usedVoice,
          model: params.modelName,
        };
      }
      return { ok: false, error: `TTS returned non-audio JSON response: ${JSON.stringify(json ?? {}).slice(0, 160)}` };
    }
    const buf = await readBoundedExternalBuffer(resp, MAX_TTS_AUDIO_BYTES, 'TTS audio response');
    const bufErr = validateTtsAudioPayload(buf, rawCt);
    if (bufErr) {
      return { ok: false, error: bufErr };
    }
    const effectiveCt = audioMediaHeader || rawCt;
    const contentType = normalizeAudioMimeType(effectiveCt, 'audio/mpeg');
    return { ok: true, buffer: buf, contentType, voice: usedVoice, model: params.modelName };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function attachHttpStatus(err: Error, status: number | undefined): Error {
  if (status !== undefined) {
    Object.assign(err, { status });
  }
  return err;
}

function extractTtsErrorStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
    return (err as { status: number }).status;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = /\bTTS HTTP (\d{3})\b/.exec(msg);
  return match ? Number(match[1]) : undefined;
}

export async function* synthesizeSpeechStreamDirect(
  cfg: VoiceFileConfig,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
    retryOn5xx?: boolean;
  },
): AsyncGenerator<VoiceTtsStreamChunk> {
  const resolved = await resolveTtsRequestParams(cfg, { ...opts, stream: true });
  if (!resolved.ok) {
    throw attachHttpStatus(new Error(resolved.error), resolved.status);
  }
  const params = resolved.params;
  const formats = getPreferredStreamFormats(params);

  let resp: Response | null = null;
  let chosenFormat: TtsStreamFormat = formats[0]!;
  let lastError = 'TTS failed';
  let lastStatus: number | undefined;
  const fallbackStatuses = params.isElevenLabs
    ? [400, 403, 415, 422]
    : params.isOpenRouterTts
      ? [400, 404, 415, 422]
      : [400, 415, 422];
  const fallbackSampleRate = params.isOpenRouterFish ? 44_100 : undefined;

  for (let i = 0; i < formats.length; i++) {
    const fmt = formats[i]!;
    chosenFormat = fmt;
    const attempt = await fetchTtsWithSmartFallback(params, fmt, {
      retryOn5xx: opts.retryOn5xx,
    });
    resp = attempt.resp;
    if (resp.ok) {
      providerStreamFormatCache.set(params.providerKey, fmt);
      break;
    }

    lastStatus = resp.status;
    lastError = attempt.detail ? `TTS HTTP ${resp.status}: ${attempt.detail}` : `TTS HTTP ${resp.status}`;
    const canFallbackFormat =
      i + 1 < formats.length && fallbackStatuses.includes(resp.status) && !params.signal.aborted;
    await resp.body?.cancel?.().catch(() => {});
    resp = null;
    if (canFallbackFormat) {
      continue;
    }
    throw attachHttpStatus(new Error(lastError), lastStatus);
  }

  if (!resp || !resp.ok) {
    throw attachHttpStatus(new Error(lastError), lastStatus);
  }

  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (rawCt.includes('application/json')) {
    const json = await readTtsJsonSafe(resp);
    const extracted = extractJsonAudioPayload(json);
    if (extracted?.kind === 'buffer') {
      const fakeResp = new Response(new Uint8Array(extracted.buffer), {
        status: 200,
        headers: { 'Content-Type': extracted.contentType },
      });
      yield* streamTtsResponseToChunks(fakeResp, {
        signal: params.signal,
        fallbackSampleRate,
        onDetectedMp3: () => {
          if (chosenFormat !== 'mp3') providerStreamFormatCache.set(params.providerKey, 'mp3');
        },
      });
      return;
    }
    if (extracted?.kind !== 'url') {
      throw new Error(`TTS returned non-audio JSON response: ${JSON.stringify(json ?? {}).slice(0, 160)}`);
    }
    const audioResp = await executeExternalFetchWithRetry(
      () => params.secondaryFetchFn(extracted.url, { method: 'GET', signal: params.signal }),
      { signal: params.signal, delaysMs: [350, 1000], retryOn5xx: true, retryOn429: true },
    );
    if (!audioResp.ok) {
      await audioResp.body?.cancel?.().catch(() => {});
      throw attachHttpStatus(new Error(`Failed to download TTS audio URL (HTTP ${audioResp.status})`), audioResp.status);
    }
    yield* streamTtsResponseToChunks(audioResp, {
      signal: params.signal,
      fallbackSampleRate,
      onDetectedMp3: () => {
        if (chosenFormat !== 'mp3') providerStreamFormatCache.set(params.providerKey, 'mp3');
      },
    });
    return;
  }

  yield* streamTtsResponseToChunks(resp, {
    signal: params.signal,
    fallbackSampleRate,
    onDetectedMp3: () => {
      if (chosenFormat !== 'mp3') {
        providerStreamFormatCache.set(params.providerKey, 'mp3');
      }
    },
  });
}

export async function* synthesizeSpeechRawStreamDirect(
  cfg: VoiceFileConfig,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
    retryOn5xx?: boolean;
  },
): AsyncGenerator<{ data: Buffer; contentType: string }> {
  const resolved = await resolveTtsRequestParams(cfg, { ...opts, stream: true });
  if (!resolved.ok) {
    throw attachHttpStatus(new Error(resolved.error), resolved.status);
  }
  const params = resolved.params;
  const { resp, detail } = await fetchTtsWithSmartFallback(params, 'mp3', {
    retryOn5xx: opts.retryOn5xx,
  });
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    throw attachHttpStatus(
      new Error(detail ? `TTS HTTP ${resp.status}: ${detail}` : `TTS HTTP ${resp.status}`),
      resp.status,
    );
  }

  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (rawCt.includes('application/json')) {
    const json = await readTtsJsonSafe(resp);
    const extracted = extractJsonAudioPayload(json);
    if (extracted?.kind === 'buffer') {
      const err = validateTtsAudioPayload(extracted.buffer, extracted.contentType);
      if (err) throw new Error(err);
      yield { data: extracted.buffer, contentType: extracted.contentType };
      return;
    }
    if (extracted?.kind !== 'url') {
      throw new Error(`TTS returned non-audio JSON response: ${JSON.stringify(json ?? {}).slice(0, 160)}`);
    }
    const audioResp = await executeExternalFetchWithRetry(
      () => params.secondaryFetchFn(extracted.url, { method: 'GET', signal: params.signal }),
      { signal: params.signal, delaysMs: [350, 1000], retryOn5xx: true, retryOn429: true },
    );
    if (!audioResp.ok) {
      await audioResp.body?.cancel?.().catch(() => {});
      throw attachHttpStatus(new Error(`Failed to download TTS audio URL (HTTP ${audioResp.status})`), audioResp.status);
    }
    yield* streamRawAudioResponse(audioResp, { signal: params.signal, fallbackContentType: 'audio/mpeg' });
    return;
  }

  yield* streamRawAudioResponse(resp, { signal: params.signal, fallbackContentType: 'audio/mpeg' });
}

type VoiceTtsCandidate = NonNullable<VoiceFileConfig['tts']>;

interface PreparedTtsCandidate {
  rawEntry: VoiceTtsCandidate;
  ttsEntry: VoiceTtsCandidate;
  cooldownKey: string;
  retryOn5xx: boolean;
}

function loadVoiceTtsCandidates(dataDir: string):
  | { ok: true; cfg: VoiceFileConfig; candidates: VoiceTtsCandidate[] }
  | { ok: false; error: string } {
  const cfg = readVoiceConfig(dataDir);
  if (!cfg || cfg.tts?.enabled === false) {
    return { ok: false, error: 'TTS is not configured or disabled' };
  }
  const candidates: VoiceTtsCandidate[] = [];
  if (cfg.tts && cfg.tts.endpoint?.trim()) {
    candidates.push(cfg.tts);
  }
  if (Array.isArray(cfg.ttsFallbacks)) {
    for (const fb of cfg.ttsFallbacks) {
      if (fb && fb.enabled !== false && fb.endpoint?.trim()) {
        candidates.push(fb);
      }
    }
  }
  if (candidates.length === 0) {
    return { ok: false, error: 'TTS endpoint is not configured' };
  }
  return { ok: true, cfg, candidates };
}

function getTtsCooldownKey(dataDir: string, entry: VoiceTtsCandidate): string {
  const providerId = /openrouter\.ai/i.test(entry.endpoint || '')
    ? 'openrouter'
    : resolveMediaProviderId(entry.provider, entry.endpoint) || 'openai';
  return `${path.resolve(dataDir)}|${providerId}|${entry.endpoint ?? ''}|${entry.model ?? ''}|${entry.oauthAccountId ?? ''}`;
}

function isTtsAvailabilityFailure(status: number | undefined): boolean {
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

function markTtsCandidateHealthy(cooldownKey: string): void {
  unhealthyTtsUntil.delete(cooldownKey);
}

function markTtsCandidateUnhealthy(cooldownKey: string): void {
  if (unhealthyTtsUntil.size >= 64) {
    const oldestKey = unhealthyTtsUntil.keys().next().value;
    if (oldestKey !== undefined) unhealthyTtsUntil.delete(oldestKey);
  }
  unhealthyTtsUntil.set(cooldownKey, Date.now() + UNHEALTHY_TTS_COOLDOWN_MS);
}

/**
 * Order healthy TTS candidates before cooled ones (keeping cooled entries as a last-resort
 * fallback) and cap timeout at 10s when another healthy candidate follows or retrying a cooled entry.
 */
function prepareTtsCandidates(
  dataDir: string,
  candidates: VoiceTtsCandidate[],
  opts: { fetchImpl?: FetchLike },
): { useLiveCooldown: boolean; entries: PreparedTtsCandidate[] } {
  const now = Date.now();
  const useLiveCooldown = !opts.fetchImpl && candidates.length > 1;
  let healthyCount = candidates.length;
  const orderedCandidates = useLiveCooldown
    ? (() => {
        const healthy = candidates.filter((entry) => (unhealthyTtsUntil.get(getTtsCooldownKey(dataDir, entry)) ?? 0) <= now);
        const cooled = candidates.filter((entry) => (unhealthyTtsUntil.get(getTtsCooldownKey(dataDir, entry)) ?? 0) > now);
        healthyCount = healthy.length;
        return healthyCount > 0 ? [...healthy, ...cooled] : candidates;
      })()
    : candidates;

  const entries = orderedCandidates.map((rawEntry, idx) => {
    // Apply the short 10s cap only when another healthy candidate follows, when retrying a cooled entry, or when all are cooled with more remaining.
    // Never shorten the last healthy candidate's configured timeout (e.g. promoted fallback B during A's cooldown).
    const shouldCapTimeout =
      !opts.fetchImpl &&
      (healthyCount > 0
        ? idx < healthyCount - 1 || idx >= healthyCount
        : idx < orderedCandidates.length - 1);
    const ttsEntry = shouldCapTimeout
      ? {
          ...rawEntry,
          timeoutMs:
            typeof rawEntry.timeoutMs === 'number' && rawEntry.timeoutMs >= 1000
              ? Math.min(rawEntry.timeoutMs, 10_000)
              : 10_000,
        }
      : rawEntry;
    return {
      rawEntry,
      ttsEntry,
      cooldownKey: getTtsCooldownKey(dataDir, rawEntry),
      retryOn5xx: idx === orderedCandidates.length - 1,
    };
  });

  return { useLiveCooldown, entries };
}

type TtsConfigSynthOpts = {
  text: string;
  voice?: string;
  speed?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  lookupFn?: DnsLookupFn;
  onError?: (err: string) => void;
};

async function* runStreamingTtsWithFallback<TChunk>(
  dataDir: string,
  opts: TtsConfigSynthOpts,
  logPrefix: string,
  streamDirect: (
    cfg: VoiceFileConfig,
    directOpts: TtsConfigSynthOpts & { dataDir: string; retryOn5xx: boolean },
  ) => AsyncGenerator<TChunk>,
): AsyncGenerator<TChunk> {
  const loaded = loadVoiceTtsCandidates(dataDir);
  if (!loaded.ok) {
    return;
  }
  const { cfg, candidates } = loaded;
  const { useLiveCooldown, entries } = prepareTtsCandidates(dataDir, candidates, opts);

  let lastError = 'TTS failed';
  for (const entry of entries) {
    const candidateCfg: VoiceFileConfig = {
      version: cfg.version,
      enabled: cfg.enabled,
      tts: entry.ttsEntry,
      selection: cfg.selection,
    };
    let yieldedAny = false;
    try {
      for await (const chunk of streamDirect(candidateCfg, {
        ...opts,
        dataDir,
        retryOn5xx: entry.retryOn5xx,
      })) {
        if (!yieldedAny) {
          yieldedAny = true;
          markTtsCandidateHealthy(entry.cooldownKey);
        }
        yield chunk;
      }
      if (yieldedAny) return;
      if (useLiveCooldown && !opts.signal?.aborted) {
        markTtsCandidateUnhealthy(entry.cooldownKey);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (opts.signal?.aborted) {
        throw err;
      }
      if (yieldedAny) {
        opts.onError?.(lastError);
        throw err;
      }
      if (useLiveCooldown && isTtsAvailabilityFailure(extractTtsErrorStatus(err))) {
        markTtsCandidateUnhealthy(entry.cooldownKey);
      }
    }
  }
  if (!opts.signal?.aborted) {
    opts.onError?.(lastError);
    if (process.env.VITEST !== 'true') {
      // eslint-disable-next-line no-console
      console.error(logPrefix, lastError);
    }
  }
  throw new Error(lastError);
}

export async function* synthesizeSpeechRawStreamFromConfig(
  dataDir: string,
  opts: TtsConfigSynthOpts,
): AsyncGenerator<{ data: Buffer; contentType: string }> {
  yield* runStreamingTtsWithFallback(
    dataDir,
    opts,
    '[rokbot-voice] Raw streaming TTS failed:',
    synthesizeSpeechRawStreamDirect,
  );
}

export async function* synthesizeSpeechStreamFromConfig(
  dataDir: string,
  opts: TtsConfigSynthOpts,
): AsyncGenerator<VoiceTtsStreamChunk> {
  yield* runStreamingTtsWithFallback(
    dataDir,
    opts,
    '[rokbot-voice] Streaming TTS failed:',
    synthesizeSpeechStreamDirect,
  );
}

export async function synthesizeSpeechFromConfigWithResult(
  dataDir: string,
  opts: TtsConfigSynthOpts,
): Promise<
  | { ok: true; buffer: Buffer; contentType: string; voice: string; model: string; isFallback: false }
  | { ok: false; configured: boolean; error: string; status?: number }
> {
  const loaded = loadVoiceTtsCandidates(dataDir);
  if (!loaded.ok) {
    return { ok: false, configured: false, error: loaded.error };
  }
  const { cfg, candidates } = loaded;
  const { useLiveCooldown, entries } = prepareTtsCandidates(dataDir, candidates, opts);
  let lastError = 'TTS failed';
  let lastStatus: number | undefined;
  let lastProviderLabel = '';
  for (const entry of entries) {
    lastProviderLabel = entry.ttsEntry.provider || entry.ttsEntry.endpoint || '';
    const candidateCfg: VoiceFileConfig = {
      version: cfg.version,
      enabled: cfg.enabled,
      tts: entry.ttsEntry,
      selection: cfg.selection,
    };
    const result = await synthesizeSpeechDirect(candidateCfg, {
      ...opts,
      dataDir,
      retryOn5xx: entry.retryOn5xx,
    });
    if (result.ok) {
      markTtsCandidateHealthy(entry.cooldownKey);
      return {
        ok: true,
        buffer: result.buffer,
        contentType: result.contentType,
        voice: result.voice,
        model: result.model,
        isFallback: false,
      };
    }
    if (useLiveCooldown && !opts.signal?.aborted && isTtsAvailabilityFailure(result.status)) {
      markTtsCandidateUnhealthy(entry.cooldownKey);
    }
    lastError = result.error;
    lastStatus = result.status;
    if (opts.signal?.aborted) break;
  }
  if (!opts.signal?.aborted) {
    opts.onError?.(lastError);
    if (process.env.VITEST !== 'true') {
      // eslint-disable-next-line no-console
      console.error('[rokbot-voice] TTS failed:', lastProviderLabel ? `(${lastProviderLabel}) ${lastError}` : lastError);
    }
  }
  return { ok: false, configured: true, error: lastError, ...(lastStatus !== undefined ? { status: lastStatus } : {}) };
}

export async function synthesizeSpeechFromConfig(
  dataDir: string,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    onError?: (err: string) => void;
  },
): Promise<{ buffer: Buffer; contentType: string; isFallback: false } | null> {
  const res = await synthesizeSpeechFromConfigWithResult(dataDir, opts);
  if (!res.ok) return null;
  return { buffer: res.buffer, contentType: res.contentType, isFallback: false };
}
