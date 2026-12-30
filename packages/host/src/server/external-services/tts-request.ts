import { randomUUID } from 'node:crypto';
import { AGENT_PLAN_BASE, AGENT_PLAN_TTS } from '../../kernel/provider-catalog.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import {
  deriveMediaEndpointForProvider,
  getMediaProviderDescriptor,
  resolveMediaProviderId,
} from '../media-provider-registry.js';
import { VOICE_PCM_OUTPUT_SAMPLE_RATE } from '../voice-stream-audio.js';
import {
  getExternalOAuthResolver,
  readSpeechConfig,
  type ExternalOAuthResolver,
  type VoiceFileConfig,
} from './config.js';
import { readErrorSnippet } from './http.js';

export type TtsStreamFormat = 'wav' | 'pcm' | 'mp3';

function resolveTtsApiKey(dataDir: string, cfg: VoiceFileConfig): string {
  const tts = cfg.tts;
  if (!tts) return '';
  if (tts.apiKeySource === 'speech') {
    const speech = readSpeechConfig(dataDir);
    if (!speech?.apiKey || !speech.endpoint || !tts.endpoint) return '';
    try {
      return new URL(tts.endpoint).origin === new URL(speech.endpoint).origin ? speech.apiKey : '';
    } catch {
      return '';
    }
  }
  return typeof tts.apiKey === 'string' ? tts.apiKey.trim() : '';
}

const FISH_REF_ID_RE = /^[0-9a-f]{32}$/i;
const LEGACY_BUILTIN_VOICES = new Set([
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
  'castor',
  'atlas',
]);
const LEGACY_BOT_VOICE_ALIASES = new Set(['castor', 'atlas']);
const PLACEHOLDER_VOICES = new Set(['default', 'auto', ...LEGACY_BUILTIN_VOICES]);

function resolveVoiceTarget(
  cfg: VoiceFileConfig,
  requestedVoice?: string,
): { provider: string; referenceId: string; voice: string; matchedCandidate: boolean } {
  const tts = cfg.tts ?? {};
  // Request format is always determined by the active TTS connection, never by candidate.provider.
  const endpointIsOpenRouter = /openrouter\.ai/i.test(tts.endpoint || '');
  const connProvider = endpointIsOpenRouter
    ? 'openrouter'
    : resolveMediaProviderId(tts.provider, tts.endpoint) || 'openai';
  const desc = getMediaProviderDescriptor(connProvider);
  const protocol = desc?.tts?.protocol ?? 'openai-speech';
  const defaultVoice = desc?.tts?.defaultVoice ?? 'alloy';
  const isOpenRouterFish = connProvider === 'openrouter' && /fish-audio/i.test(tts.model || '');
  const candidates = Array.isArray(cfg.selection?.candidates) ? cfg.selection!.candidates! : [];
  const needle = (requestedVoice ?? '').trim();
  const configuredRef = tts.referenceId?.trim() || candidates[0]?.referenceId?.trim() || '';
  const configuredVoice = tts.voice?.trim() || tts.referenceId?.trim() || '';

  if (needle && needle.toLowerCase() !== 'auto') {
    const match = candidates.find(
      (c) =>
        c.id === needle ||
        c.referenceId === needle ||
        c.voice === needle ||
        c.name === needle,
    );
    if (match) {
      const resolvedVal = match.voice?.trim() || match.referenceId?.trim() || match.id.trim();
      const resolvedRef = match.referenceId?.trim() || resolvedVal;
      return {
        provider: connProvider,
        referenceId: resolvedRef,
        voice: resolvedVal,
        matchedCandidate: true,
      };
    }

    const needleLower = needle.toLowerCase();
    const isBotAlias = LEGACY_BOT_VOICE_ALIASES.has(needleLower);
    if (protocol === 'fish-tts') {
      // Pass through valid 32-hex Fish reference IDs, or custom IDs in minimal setups without hex defaults/candidates.
      if (
        FISH_REF_ID_RE.test(needle) ||
        (!FISH_REF_ID_RE.test(configuredRef) && candidates.length === 0 && !isBotAlias)
      ) {
        return {
          provider: connProvider,
          referenceId: needle,
          voice: needle,
          matchedCandidate: false,
        };
      }
    } else if (isOpenRouterFish) {
      if (!PLACEHOLDER_VOICES.has(needleLower)) {
        return {
          provider: connProvider,
          referenceId: configuredRef || needle,
          voice: needle,
          matchedCandidate: false,
        };
      }
    } else {
      const modelUsesCustomRefIds =
        protocol === 'elevenlabs-tts' ||
        /fish-audio/i.test(tts.model || '') ||
        FISH_REF_ID_RE.test(configuredVoice);
      const isStalePlaceholder =
        isBotAlias ||
        (needleLower === 'alloy' && Boolean(configuredVoice) && configuredVoice.toLowerCase() !== 'alloy') ||
        (modelUsesCustomRefIds &&
          LEGACY_BUILTIN_VOICES.has(needleLower) &&
          (Boolean(configuredVoice) || candidates.length > 0));
      if (!isStalePlaceholder) {
        return {
          provider: connProvider,
          referenceId: configuredRef || needle,
          voice: needle,
          matchedCandidate: false,
        };
      }
    }
  }

  const first = candidates[0];
  if (first && !tts.referenceId && !tts.voice) {
    const firstVal = first.voice?.trim() || first.referenceId?.trim() || first.id;
    return {
      provider: connProvider,
      referenceId: first.referenceId?.trim() || firstVal,
      voice: firstVal,
      matchedCandidate: true,
    };
  }

  const fallbackRef = tts.referenceId?.trim() || '';
  const fallbackVoice = tts.voice?.trim() || fallbackRef || defaultVoice;
  if (isOpenRouterFish && PLACEHOLDER_VOICES.has(fallbackVoice.toLowerCase())) {
    return {
      provider: connProvider,
      referenceId: PLACEHOLDER_VOICES.has(fallbackRef.toLowerCase()) ? '' : fallbackRef,
      voice: '',
      matchedCandidate: false,
    };
  }

  return {
    provider: connProvider,
    referenceId: fallbackRef,
    voice: fallbackVoice,
    matchedCandidate: false,
  };
}

const TTS_RATE_LIMIT_RETRY_DELAYS_MS = [1200, 2500];
const TTS_MAX_RETRY_AFTER_MS = 4000;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Request aborted'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headers: Headers | undefined, fallbackMs: number): number {
  const raw = headers?.get?.('retry-after');
  const sec = raw ? Number(raw.trim()) : NaN;
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(TTS_MAX_RETRY_AFTER_MS, Math.round(sec * 1000));
  }
  return fallbackMs;
}

interface TtsBodyOptions {
  overrideVoice?: string | null;
  includeSpeed?: boolean;
}

export interface ResolvedTtsRequestParams {
  fetchFn: FetchLike;
  targetEndpoint: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  isStream: boolean;
  isFish: boolean;
  isElevenLabs: boolean;
  isVolcengine: boolean;
  isOpenRouterTts: boolean;
  isOpenRouterFish: boolean;
  providerKey: string;
  modelName: string;
  fishRefId: string;
  resolvedVoice: string;
  speed: number;
  latency: string;
  defaultFishRefFallback: string | null;
  defaultOpenRouterVoiceFallback: string | null;
  makeBody: (format: TtsStreamFormat, bodyOpts?: TtsBodyOptions) => string;
  resolveRequest: (format: TtsStreamFormat) => { url: string; headers: Record<string, string> };
}

async function resolveOAuthWithSignal(
  resolver: ExternalOAuthResolver,
  accountId: string,
  signal: AbortSignal,
) {
  if (signal.aborted) {
    throw signal.reason ?? new Error('Request aborted');
  }
  const oauthPromise = Promise.resolve(resolver(accountId));
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      oauthPromise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('Request aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    oauthPromise.catch(() => {});
  }
}

export async function resolveTtsRequestParams(
  cfg: VoiceFileConfig,
  opts: {
    text: string;
    voice?: string;
    speed?: number;
    stream?: boolean;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
  },
): Promise<{ ok: true; params: ResolvedTtsRequestParams } | { ok: false; error: string; status?: number }> {
  const endpoint = cfg?.tts?.endpoint?.trim();
  if (!cfg || !endpoint) {
    return { ok: false, error: 'TTS endpoint is not configured' };
  }
  if (!opts.text?.trim()) {
    return { ok: false, status: 400, error: 'TTS text is empty' };
  }
  if (opts.signal?.aborted) {
    return { ok: false, error: 'Request aborted' };
  }

  const timeoutMs =
    typeof cfg.tts?.timeoutMs === 'number' && cfg.tts.timeoutMs >= 1000 ? cfg.tts.timeoutMs : 30_000;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

  const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  let apiKey = opts.dataDir
    ? resolveTtsApiKey(opts.dataDir, cfg)
    : typeof cfg.tts?.apiKey === 'string'
      ? cfg.tts.apiKey.trim()
      : '';
  if (!apiKey && cfg.tts?.oauthAccountId) {
    const resolver =
      opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined);
    if (!resolver) {
      return { ok: false, error: 'OAuth token resolver unavailable' };
    }
    try {
      const resolved = await resolveOAuthWithSignal(resolver, cfg.tts.oauthAccountId, signal);
      apiKey = resolved.token;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'OAuth token resolution failed' };
    }
  }
  if (/^https?:\/\//i.test(apiKey)) {
    return {
      ok: false,
      status: 401,
      error: 'TTS API key is configured as a URL instead of a valid API key — please update the provider API key in Admin',
    };
  }
  const target = resolveVoiceTarget(cfg, opts.voice);
  const speed =
    typeof opts.speed === 'number' && Number.isFinite(opts.speed)
      ? Math.round(Math.max(0.5, Math.min(2.0, opts.speed)) * 100) / 100
      : typeof cfg.tts?.speed === 'number' && Number.isFinite(cfg.tts.speed)
        ? Math.round(Math.max(0.5, Math.min(2.0, cfg.tts.speed)) * 100) / 100
        : 1.0;

  const desc = getMediaProviderDescriptor(target.provider) ?? getMediaProviderDescriptor('openai')!;
  const isOpenRouterTts = desc.id === 'openrouter' || /openrouter\.ai/i.test(endpoint);
  const protocol = isOpenRouterTts ? 'openai-speech' : (desc.tts?.protocol ?? 'openai-speech');
  const openRouterHeaders = isOpenRouterTts
    ? (getMediaProviderDescriptor('openrouter')?.tts?.extraHeaders ?? {
        'HTTP-Referer': 'https://rokbot.dev',
        'X-Title': 'RokBot',
      })
    : {};
  const extraHeaders = { ...openRouterHeaders, ...(desc.tts?.extraHeaders ?? {}) };
  const defaultVoice = isOpenRouterTts ? '' : (desc.tts?.defaultVoice ?? 'alloy');
  const isFish = protocol === 'fish-tts' && !isOpenRouterTts;
  const isElevenLabs = protocol === 'elevenlabs-tts';
  const isVolcengine = protocol === 'volcengine-tts';

  const modelName = cfg.tts?.model || desc.defaultModels?.tts || 'tts-1';
  const isOpenRouterFish = isOpenRouterTts && /fish-audio/i.test(modelName);
  const fishRefId = target.referenceId || (isFish && target.voice ? target.voice : '');
  const elevenVoiceId =
    (target.voice && target.voice !== 'alloy' ? target.voice : '') ||
    target.referenceId ||
    cfg.tts?.voice?.trim() ||
    defaultVoice ||
    '21m00Tcm4TlvDq8ikWAM';
  const rawResolvedVoice = isFish
    ? fishRefId || ''
    : isElevenLabs
      ? elevenVoiceId
      : isOpenRouterTts
        ? target.voice || target.referenceId || defaultVoice || ''
        : target.voice || target.referenceId || defaultVoice || 'alloy';
  const isPlaceholder = PLACEHOLDER_VOICES.has(rawResolvedVoice.toLowerCase());
  const resolvedVoice = isVolcengine && isPlaceholder
    ? defaultVoice
    : isOpenRouterFish && !target.matchedCandidate && isPlaceholder
      ? ''
      : rawResolvedVoice;
  const cleanEp = endpoint.replace(/\/+$/, '');
  const targetEndpoint =
    isElevenLabs && /\/text-to-speech\/?$/i.test(endpoint)
      ? `${cleanEp}/${encodeURIComponent(elevenVoiceId)}`
      : isOpenRouterTts && !/\/(?:audio\/speech|tts|text-to-speech)\/?$/i.test(cleanEp)
        ? /^https?:\/\/(?:www\.)?openrouter\.ai$/i.test(cleanEp)
          ? 'https://openrouter.ai/api/v1/audio/speech'
          : deriveMediaEndpointForProvider('tts', 'openrouter', cleanEp).endpoint
        : isVolcengine && cleanEp === AGENT_PLAN_BASE ? AGENT_PLAN_TTS : endpoint;

  const headers: Record<string, string> =
    protocol === 'elevenlabs-tts'
      ? {
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
          ...(apiKey ? { 'xi-api-key': apiKey } : {}),
          ...extraHeaders,
          ...(cfg.tts?.headers ?? {}),
        }
      : {
          'Content-Type': 'application/json',
          ...(apiKey && !isVolcengine ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...extraHeaders,
          ...(cfg.tts?.headers ?? {}),
        };
  if (isVolcengine) {
    if (apiKey) headers['X-Api-Key'] = apiKey;
    headers['X-Api-Resource-Id'] = modelName.replace(/^doubao-/, '');
    headers['X-Api-Request-Id'] = randomUUID();
  }
  if (protocol === 'fish-tts' && modelName) {
    headers.model = modelName;
  }

  const latency = cfg.tts?.latency ?? 'balanced';
  const defaultRef =
    cfg.tts?.referenceId?.trim() ||
    cfg.selection?.candidates?.[0]?.referenceId?.trim() ||
    '';
  const defaultFishRefFallback = defaultRef && defaultRef !== fishRefId ? defaultRef : null;
  const rawOrDefaultVoice =
    cfg.tts?.referenceId?.trim() ||
    cfg.tts?.voice?.trim() ||
    cfg.selection?.candidates?.[0]?.voice?.trim() ||
    cfg.selection?.candidates?.[0]?.referenceId?.trim() ||
    '';
  const defaultOpenRouterVoiceFallback =
    rawOrDefaultVoice &&
    rawOrDefaultVoice !== resolvedVoice &&
    !(isOpenRouterFish && PLACEHOLDER_VOICES.has(rawOrDefaultVoice.toLowerCase()))
      ? rawOrDefaultVoice
      : null;
  const providerKey = `${isFish ? 'fish' : isElevenLabs ? 'elevenlabs' : isOpenRouterTts ? 'openrouter' : target.provider || 'openai'}\0${targetEndpoint}\0${modelName}`;

  const makeBody = (format: TtsStreamFormat, bodyOpts?: TtsBodyOptions) => {
    if (isVolcengine) {
      return JSON.stringify({
        req_params: {
          text: opts.text,
          speaker: resolvedVoice,
          audio_params: {
            format,
            sample_rate: VOICE_PCM_OUTPUT_SAMPLE_RATE,
            speech_rate: Math.round((speed - 1) * 100),
          },
        },
      });
    }
    if (isFish) {
      const effectiveFishRef =
        bodyOpts?.overrideVoice === undefined ? fishRefId : (bodyOpts.overrideVoice ?? '');
      return JSON.stringify({
        text: opts.text,
        format,
        ...(format === 'wav' || format === 'pcm' ? { sample_rate: VOICE_PCM_OUTPUT_SAMPLE_RATE } : {}),
        latency,
        prosody: { speed },
        ...(effectiveFishRef ? { reference_id: effectiveFishRef } : {}),
      });
    }
    if (isElevenLabs) {
      return JSON.stringify({
        text: opts.text,
        model_id: modelName,
        ...(speed !== 1.0 ? { voice_settings: { stability: 0.5, similarity_boost: 0.75, speed } } : {}),
      });
    }
    const effectiveVoice =
      bodyOpts?.overrideVoice === undefined ? resolvedVoice : (bodyOpts.overrideVoice ?? '');
    if (isOpenRouterTts) {
      const shouldSendSpeed = (bodyOpts?.includeSpeed ?? true) && speed !== 1;
      return JSON.stringify({
        model: modelName,
        input: opts.text,
        ...(effectiveVoice ? { voice: effectiveVoice } : {}),
        ...(shouldSendSpeed ? { speed } : {}),
        response_format: format,
      });
    }
    const shouldSendSpeed = bodyOpts?.includeSpeed ?? true;
    return JSON.stringify({
      model: modelName,
      input: opts.text,
      voice: effectiveVoice || 'alloy',
      ...(shouldSendSpeed ? { speed } : {}),
      response_format: format,
    });
  };

  const isStream = Boolean(opts.stream);
  const resolveRequest = (format: TtsStreamFormat): { url: string; headers: Record<string, string> } => {
    if (isElevenLabs && isStream) {
      let baseUrl = targetEndpoint;
      try {
        const parsed = new URL(targetEndpoint);
        if (!/\/stream\/?$/i.test(parsed.pathname)) {
          parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/stream`;
        }
        parsed.searchParams.set('output_format', format === 'pcm' ? 'pcm_24000' : 'mp3_44100_128');
        baseUrl = parsed.toString();
      } catch {
        const clean = targetEndpoint.replace(/\/+$/, '');
        const withStream = /\/stream$/i.test(clean) ? clean : `${clean}/stream`;
        const sep = withStream.includes('?') ? '&' : '?';
        baseUrl = `${withStream}${sep}output_format=${format === 'pcm' ? 'pcm_24000' : 'mp3_44100_128'}`;
      }
      return {
        url: baseUrl,
        headers: {
          ...headers,
          Accept: format === 'pcm' ? 'audio/pcm' : 'audio/mpeg',
        },
      };
    }
    return { url: targetEndpoint, headers };
  };

  return {
    ok: true,
    params: {
      fetchFn,
      targetEndpoint,
      headers,
      signal,
      isStream,
      isFish,
      isElevenLabs,
      isVolcengine,
      isOpenRouterTts,
      isOpenRouterFish,
      providerKey,
      modelName,
      fishRefId,
      resolvedVoice,
      speed,
      latency,
      defaultFishRefFallback,
      defaultOpenRouterVoiceFallback,
      makeBody,
      resolveRequest,
    },
  };
}

async function fetchTtsWith429Retry(
  params: ResolvedTtsRequestParams,
  format: TtsStreamFormat,
  bodyOpts?: TtsBodyOptions,
): Promise<Response> {
  const reqTarget = params.resolveRequest(format);
  let resp: Response | null = null;
  for (let attempt = 0; attempt <= TTS_RATE_LIMIT_RETRY_DELAYS_MS.length; attempt += 1) {
    resp = await fetchWithTransientRetry(
      params.fetchFn,
      reqTarget.url,
      {
        method: 'POST',
        headers: reqTarget.headers,
        body: params.makeBody(format, bodyOpts),
        signal: params.signal,
      },
      { delaysMs: [350, 1000], signal: params.signal },
    );
    if (resp.status !== 429 || attempt >= TTS_RATE_LIMIT_RETRY_DELAYS_MS.length || params.signal.aborted) {
      return resp;
    }
    const waitMs = parseRetryAfterMs(resp.headers, TTS_RATE_LIMIT_RETRY_DELAYS_MS[attempt]!);
    await resp.body?.cancel().catch(() => {});
    await sleepAbortable(waitMs, params.signal);
  }
  return resp!;
}

// OpenSpeech sends newline-delimited JSON, independent of HTTP chunk boundaries.
// Decode incrementally so live voice can start playing before the last packet.
function decodeVolcengineAudio(resp: Response, format: TtsStreamFormat): Response {
  if (!resp.body) throw new Error('Empty OpenSpeech response');
  const decoder = new TextDecoder();
  let pending = '';
  let hasAudio = false;
  const audio = resp.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (decodeLine(line, controller)) {
          controller.terminate();
          return;
        }
      }
    },
    flush(controller) {
      if (!decodeLine(pending + decoder.decode(), controller)) throw new Error('Incomplete OpenSpeech response');
    },
  }));

  function decodeLine(line: string, controller: TransformStreamDefaultController<Uint8Array>): boolean {
    if (!line.trim()) return false;
    const packet = JSON.parse(line) as { code?: number; message?: string; data?: string };
    if (packet.code === 20000000) {
      if (!hasAudio) throw new Error('OpenSpeech returned no audio');
      return true;
    }
    if (packet.code) throw new Error('OpenSpeech ' + packet.code + ': ' + (packet.message || 'TTS failed'));
    if (packet.data) {
      const bytes = Buffer.from(packet.data, 'base64');
      if (!bytes.length) throw new Error('Invalid OpenSpeech audio packet');
      hasAudio = true;
      controller.enqueue(bytes);
    }
    return false;
  }
  return new Response(audio, { headers: { 'Content-Type': format === 'mp3' ? 'audio/mpeg' : 'audio/pcm' } });
}

export async function fetchTtsWithSmartFallback(
  params: ResolvedTtsRequestParams,
  format: TtsStreamFormat,
): Promise<{ resp: Response; detail: string; usedVoice: string }> {
  let resp = await fetchTtsWith429Retry(params, format);
  if (resp.ok) {
    if (params.isVolcengine) resp = decodeVolcengineAudio(resp, format);
    return { resp, detail: '', usedVoice: params.resolvedVoice };
  }
  let detail = await readErrorSnippet(resp);
  let usedVoice = params.resolvedVoice;

  if (
    params.isFish &&
    resp.status === 400 &&
    /reference not found/i.test(detail) &&
    params.fishRefId &&
    !params.signal.aborted
  ) {
    await resp.body?.cancel().catch(() => {});
    resp = await fetchTtsWith429Retry(params, format, { overrideVoice: params.defaultFishRefFallback });
    if (resp.ok) {
      return { resp, detail: '', usedVoice: params.defaultFishRefFallback ?? '' };
    }
    detail = await readErrorSnippet(resp);
  }

  if (params.isOpenRouterTts && [400, 404, 422].includes(resp.status) && !params.signal.aborted) {
    // 1. If non-default speed was sent, retry without speed first (e.g. :free tier rejecting speed param).
    if (params.speed !== 1) {
      await resp.body?.cancel().catch(() => {});
      resp = await fetchTtsWith429Retry(params, format, { includeSpeed: false });
      if (resp.ok) {
        return { resp, detail: '', usedVoice };
      }
      detail = await readErrorSnippet(resp);
    }

    // 2. If voice was sent and rejected, try fallback default voice, then omit voice altogether.
    if ([400, 404, 422].includes(resp.status) && params.resolvedVoice && !params.signal.aborted) {
      if (params.defaultOpenRouterVoiceFallback) {
        await resp.body?.cancel().catch(() => {});
        resp = await fetchTtsWith429Retry(params, format, {
          overrideVoice: params.defaultOpenRouterVoiceFallback,
          includeSpeed: false,
        });
        if (resp.ok) {
          return { resp, detail: '', usedVoice: params.defaultOpenRouterVoiceFallback };
        }
        detail = await readErrorSnippet(resp);
      }

      if ([400, 404, 422].includes(resp.status) && !params.signal.aborted) {
        await resp.body?.cancel().catch(() => {});
        resp = await fetchTtsWith429Retry(params, format, {
          overrideVoice: null,
          includeSpeed: false,
        });
        if (resp.ok) {
          return { resp, detail: '', usedVoice: '' };
        }
        detail = await readErrorSnippet(resp);
      }
    }
  }

  return { resp, detail, usedVoice };
}
