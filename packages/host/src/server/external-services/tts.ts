import path from 'node:path';
import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { resolveMediaProviderId } from '../media-provider-registry.js';
import { readVoiceConfig, type ExternalOAuthResolver, type VoiceFileConfig } from './config.js';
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

export async function synthesizeSpeechDirect(
  cfg: VoiceFileConfig,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
  },
): Promise<
  | { ok: true; buffer: Buffer; contentType: string; voice: string; model: string }
  | { ok: false; error: string; status?: number }
> {
  const resolved = await resolveTtsRequestParams(cfg, opts);
  if (!resolved.ok) return resolved;
  const params = resolved.params;

  try {
    const { resp, detail, usedVoice } = await fetchTtsWithSmartFallback(params, 'mp3');
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        error: detail ? `TTS HTTP ${resp.status}: ${detail}` : `TTS HTTP ${resp.status}`,
      };
    }
    const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
    const audioMediaHeader = (resp.headers.get('x-audio-media-type') ?? '').toLowerCase();
    if (rawCt.includes('application/json')) {
      const json = await resp.json().catch(() => null);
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
        const audioResp = await fetchWithTransientRetry(
          params.fetchFn,
          extracted.url,
          { method: 'GET', signal: params.signal },
          { delaysMs: [350, 1000], signal: params.signal, retryOn5xx: true },
        );
        if (!audioResp.ok) {
          return { ok: false, status: audioResp.status, error: `Failed to download TTS audio URL (HTTP ${audioResp.status})` };
        }
        const dlBuf = Buffer.from(await audioResp.arrayBuffer());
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
    const buf = Buffer.from(await resp.arrayBuffer());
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

export async function* synthesizeSpeechStreamDirect(
  cfg: VoiceFileConfig,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
  },
): AsyncGenerator<VoiceTtsStreamChunk> {
  const resolved = await resolveTtsRequestParams(cfg, { ...opts, stream: true });
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  const params = resolved.params;
  const formats = getPreferredStreamFormats(params);

  let resp: Response | null = null;
  let chosenFormat: TtsStreamFormat = formats[0]!;
  let lastError = 'TTS failed';
  const fallbackStatuses = params.isElevenLabs
    ? [400, 403, 415, 422]
    : params.isOpenRouterTts
      ? [400, 404, 415, 422]
      : [400, 415, 422];
  const fallbackSampleRate = params.isOpenRouterFish ? 44_100 : undefined;

  for (let i = 0; i < formats.length; i++) {
    const fmt = formats[i]!;
    chosenFormat = fmt;
    const attempt = await fetchTtsWithSmartFallback(params, fmt);
    resp = attempt.resp;
    if (resp.ok) {
      providerStreamFormatCache.set(params.providerKey, fmt);
      break;
    }

    lastError = attempt.detail ? `TTS HTTP ${resp.status}: ${attempt.detail}` : `TTS HTTP ${resp.status}`;
    const canFallbackFormat =
      i + 1 < formats.length && fallbackStatuses.includes(resp.status) && !params.signal.aborted;
    await resp.body?.cancel().catch(() => {});
    resp = null;
    if (canFallbackFormat) {
      continue;
    }
    throw new Error(lastError);
  }

  if (!resp || !resp.ok) {
    throw new Error(lastError);
  }

  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (rawCt.includes('application/json')) {
    const json = await resp.json().catch(() => null);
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
    const audioResp = await fetchWithTransientRetry(
      params.fetchFn,
      extracted.url,
      { method: 'GET', signal: params.signal },
      { delaysMs: [350, 1000], signal: params.signal, retryOn5xx: true },
    );
    if (!audioResp.ok) {
      throw new Error(`Failed to download TTS audio URL (HTTP ${audioResp.status})`);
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
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
  },
): AsyncGenerator<{ data: Buffer; contentType: string }> {
  const resolved = await resolveTtsRequestParams(cfg, { ...opts, stream: true });
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  const params = resolved.params;
  const { resp, detail } = await fetchTtsWithSmartFallback(params, 'mp3');
  if (!resp.ok) {
    throw new Error(detail ? `TTS HTTP ${resp.status}: ${detail}` : `TTS HTTP ${resp.status}`);
  }

  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (rawCt.includes('application/json')) {
    const json = await resp.json().catch(() => null);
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
    const audioResp = await fetchWithTransientRetry(
      params.fetchFn,
      extracted.url,
      { method: 'GET', signal: params.signal },
      { delaysMs: [350, 1000], signal: params.signal, retryOn5xx: true },
    );
    if (!audioResp.ok) {
      throw new Error(`Failed to download TTS audio URL (HTTP ${audioResp.status})`);
    }
    yield* streamRawAudioResponse(audioResp, { signal: params.signal, fallbackContentType: 'audio/mpeg' });
    return;
  }

  yield* streamRawAudioResponse(resp, { signal: params.signal, fallbackContentType: 'audio/mpeg' });
}

export async function* synthesizeSpeechRawStreamFromConfig(
  dataDir: string,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    onError?: (err: string) => void;
  },
): AsyncGenerator<{ data: Buffer; contentType: string }> {
  const cfg = readVoiceConfig(dataDir);
  if (!cfg || cfg.tts?.enabled === false) {
    return;
  }
  const candidates: Array<NonNullable<VoiceFileConfig['tts']>> = [];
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
    return;
  }

  let lastError = 'TTS failed';
  for (const ttsEntry of candidates) {
    const candidateCfg: VoiceFileConfig = {
      version: cfg.version,
      enabled: cfg.enabled,
      tts: ttsEntry,
      selection: cfg.selection,
    };
    let yieldedAny = false;
    try {
      for await (const chunk of synthesizeSpeechRawStreamDirect(candidateCfg, { ...opts, dataDir })) {
        yieldedAny = true;
        yield chunk;
      }
      if (yieldedAny) return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (opts.signal?.aborted) {
        throw err;
      }
      if (yieldedAny) {
        opts.onError?.(lastError);
        throw err;
      }
    }
  }
  if (!opts.signal?.aborted) {
    opts.onError?.(lastError);
    if (process.env.VITEST !== 'true') {
      // eslint-disable-next-line no-console
      console.error('[rokbot-voice] Raw streaming TTS failed:', lastError);
    }
  }
  throw new Error(lastError);
}

export async function* synthesizeSpeechStreamFromConfig(
  dataDir: string,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    onError?: (err: string) => void;
  },
): AsyncGenerator<VoiceTtsStreamChunk> {
  const cfg = readVoiceConfig(dataDir);
  if (!cfg || cfg.tts?.enabled === false) {
    return;
  }
  const candidates: Array<NonNullable<VoiceFileConfig['tts']>> = [];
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
    return;
  }

  let lastError = 'TTS failed';
  for (const ttsEntry of candidates) {
    const candidateCfg: VoiceFileConfig = {
      version: cfg.version,
      enabled: cfg.enabled,
      tts: ttsEntry,
      selection: cfg.selection,
    };
    let yieldedAny = false;
    try {
      for await (const chunk of synthesizeSpeechStreamDirect(candidateCfg, { ...opts, dataDir })) {
        yieldedAny = true;
        yield chunk;
      }
      if (yieldedAny) return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (opts.signal?.aborted) {
        throw err;
      }
      if (yieldedAny) {
        opts.onError?.(lastError);
        throw err;
      }
    }
  }
  if (!opts.signal?.aborted) {
    opts.onError?.(lastError);
    if (process.env.VITEST !== 'true') {
      // eslint-disable-next-line no-console
      console.error('[rokbot-voice] Streaming TTS failed:', lastError);
    }
  }
  throw new Error(lastError);
}

export async function synthesizeSpeechFromConfigWithResult(
  dataDir: string,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    onError?: (err: string) => void;
  },
): Promise<
  | { ok: true; buffer: Buffer; contentType: string; voice: string; model: string; isFallback: false }
  | { ok: false; configured: boolean; error: string; status?: number }
> {
  const cfg = readVoiceConfig(dataDir);
  if (!cfg || cfg.tts?.enabled === false) {
    return { ok: false, configured: false, error: 'TTS is not configured or disabled' };
  }
  const candidates: Array<NonNullable<VoiceFileConfig['tts']>> = [];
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
    return { ok: false, configured: false, error: 'TTS endpoint is not configured' };
  }
  const now = Date.now();
  const resolvedProviderId = (entry: NonNullable<VoiceFileConfig['tts']>) =>
    /openrouter\.ai/i.test(entry.endpoint || '')
      ? 'openrouter'
      : resolveMediaProviderId(entry.provider, entry.endpoint) || 'openai';
  const entryCooldownKey = (entry: NonNullable<VoiceFileConfig['tts']>) =>
    `${path.resolve(dataDir)}|${resolvedProviderId(entry)}|${entry.endpoint ?? ''}|${entry.model ?? ''}|${entry.oauthAccountId ?? ''}`;
  const isAvailabilityFailure = (status: number | undefined) =>
    status === undefined || status === 408 || status === 429 || status >= 500;
  const useLiveCooldown = !opts.fetchImpl && candidates.length > 1;
  let healthyCount = candidates.length;
  const orderedCandidates = useLiveCooldown
    ? (() => {
        const healthy = candidates.filter((entry) => (unhealthyTtsUntil.get(entryCooldownKey(entry)) ?? 0) <= now);
        const cooled = candidates.filter((entry) => (unhealthyTtsUntil.get(entryCooldownKey(entry)) ?? 0) > now);
        healthyCount = healthy.length;
        return healthyCount > 0 ? [...healthy, ...cooled] : candidates;
      })()
    : candidates;
  let lastError = 'TTS failed';
  let lastStatus: number | undefined;
  let lastProviderLabel = '';
  for (let idx = 0; idx < orderedCandidates.length; idx++) {
    const rawEntry = orderedCandidates[idx]!;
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
    lastProviderLabel = ttsEntry.provider || ttsEntry.endpoint || '';
    const candidateCfg: VoiceFileConfig = {
      version: cfg.version,
      enabled: cfg.enabled,
      tts: ttsEntry,
      selection: cfg.selection,
    };
    const result = await synthesizeSpeechDirect(candidateCfg, { ...opts, dataDir });
    const cKey = entryCooldownKey(rawEntry);
    if (result.ok) {
      unhealthyTtsUntil.delete(cKey);
      return {
        ok: true,
        buffer: result.buffer,
        contentType: result.contentType,
        voice: result.voice,
        model: result.model,
        isFallback: false,
      };
    }
    if (useLiveCooldown && !opts.signal?.aborted && isAvailabilityFailure(result.status)) {
      if (unhealthyTtsUntil.size >= 64) {
        const oldestKey = unhealthyTtsUntil.keys().next().value;
        if (oldestKey !== undefined) unhealthyTtsUntil.delete(oldestKey);
      }
      unhealthyTtsUntil.set(cKey, Date.now() + UNHEALTHY_TTS_COOLDOWN_MS);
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
    onError?: (err: string) => void;
  },
): Promise<{ buffer: Buffer; contentType: string; isFallback: false } | null> {
  const res = await synthesizeSpeechFromConfigWithResult(dataDir, opts);
  if (!res.ok) return null;
  return { buffer: res.buffer, contentType: res.contentType, isFallback: false };
}
