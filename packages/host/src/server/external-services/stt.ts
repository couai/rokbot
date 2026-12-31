import { buildCodexOAuthHeaders } from '../../kernel/model-catalog.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import { getMediaProviderDescriptor, resolveMediaProviderId } from '../media-provider-registry.js';
import {
  getExternalOAuthResolver,
  readSpeechConfig,
  type ExternalOAuthResolver,
  type SpeechFileConfig,
} from './config.js';
import {
  computeCandidateAttemptTimeoutMs,
  createSafeExternalFetch,
  executeExternalFetchWithRetry,
  readBoundedExternalJson,
  readBoundedExternalText,
  readErrorSnippet,
  resolveOAuthWithSignal,
} from './http.js';

const MAX_STT_RESPONSE_BYTES = 2 * 1024 * 1024;

const MIME_TO_EXT: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/3gpp': '3gp',
  'audio/3gpp2': '3g2',
  'audio/amr': 'amr',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/x-aac': 'aac',
};

export function cleanSttTranscript(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/<\|[^|<>]*\|>/g, ' ')
    .replace(/\[(?:电话中的声音|混响|背景音乐|音乐|掌声|笑声|咳嗽|呼吸|噪音|噪声|静音|杂音|环境音)\]/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export async function transcribeAudioDirect(
  cfg: SpeechFileConfig,
  opts: {
    audio: Buffer;
    mimeType?: string;
    filename?: string;
    language?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
    retryOn5xx?: boolean;
    retryOn429?: boolean;
  },
): Promise<
  | { ok: true; text: string; language?: string; provider: string }
  | { ok: false; error: string; status?: number }
> {
  const endpoint = cfg?.endpoint?.trim();
  if (!cfg || !endpoint) {
    return { ok: false, error: 'STT endpoint is not configured' };
  }
  if (opts.audio.length === 0) {
    return { ok: false, error: 'Audio payload is empty' };
  }
  if (opts.signal?.aborted) {
    return { ok: false, error: 'Request aborted' };
  }

  const fetchFn = createSafeExternalFetch({
    fetchImpl: opts.fetchImpl,
    allowLocalhost: true,
    lookupFn: opts.lookupFn,
  });
  const mimeType = (opts.mimeType ?? 'audio/wav').split(';')[0]!.trim().toLowerCase() || 'audio/wav';
  const ext = MIME_TO_EXT[mimeType] ?? 'wav';
  const filename = opts.filename?.trim() || `recording.${ext}`;
  const language = (opts.language ?? cfg.language ?? '').trim();

  const sttProviderId = resolveMediaProviderId(cfg.provider, endpoint, undefined, undefined, cfg.model);
  const sttDesc = getMediaProviderDescriptor(sttProviderId);
  const sttProtocol = sttDesc?.stt?.protocol ?? 'openai-multipart';
  const sttExtraHeaders = sttDesc?.stt?.extraHeaders ?? {};
  const isCodexDictation = sttProtocol === 'codex-transcribe';
  const isOpenRouterStt = sttProtocol === 'openrouter-audio-json';

  const cfgTimeoutMs = typeof cfg.timeoutMs === 'number' && cfg.timeoutMs >= 1000 ? cfg.timeoutMs : 30_000;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs >= 100
      ? Math.min(cfgTimeoutMs, opts.timeoutMs)
      : cfgTimeoutMs;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

  const retryOpts = {
    delaysMs: [350, 1000],
    signal,
    retryOn5xx: Boolean(opts.retryOn5xx),
    retryOn429: opts.retryOn429 ?? true,
  };

  let authToken = cfg.apiKey?.trim() || '';
  let chatgptAccountId: string | null = null;
  if (!authToken && cfg.oauthAccountId) {
    const resolver = opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined);
    if (!resolver) return { ok: false, error: 'OAuth token resolver unavailable' };
    try {
      const resolved = await resolveOAuthWithSignal(resolver, cfg.oauthAccountId, signal);
      authToken = resolved.token;
      chatgptAccountId = resolved.chatgptAccountId ?? null;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'OAuth token resolution failed' };
    }
  }
  if (/^https?:\/\//i.test(authToken)) {
    return {
      ok: false,
      status: 401,
      error: 'STT API key is configured as a URL instead of a valid API key — please update the provider API key in Admin',
    };
  }

  const isDeepgram = sttProtocol === 'deepgram-listen';
  const isFishAsr = sttProtocol === 'fish-asr';
  const isElevenStt = sttProtocol === 'elevenlabs-stt';

  if (isDeepgram) {
    let dgUrl: URL;
    try {
      dgUrl = new URL(endpoint);
    } catch {
      return { ok: false, error: `Invalid Deepgram STT endpoint: ${endpoint}` };
    }
    if (!dgUrl.searchParams.has('model')) {
      dgUrl.searchParams.set('model', cfg.model?.trim() || 'nova-2');
    }
    if (!dgUrl.searchParams.has('smart_format')) {
      dgUrl.searchParams.set('smart_format', 'true');
    }
    if (language && language.toLowerCase() !== 'auto') {
      if (!dgUrl.searchParams.has('language')) dgUrl.searchParams.set('language', language);
    } else if (!dgUrl.searchParams.has('language') && !dgUrl.searchParams.has('detect_language')) {
      dgUrl.searchParams.set('detect_language', 'true');
    }
    try {
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(dgUrl.toString(), {
            method: 'POST',
            headers: {
              'Content-Type': mimeType,
              Accept: 'application/json',
              ...(authToken ? { Authorization: `Token ${authToken}` } : {}),
              ...sttExtraHeaders,
              ...(cfg.headers ?? {}),
            },
            body: new Uint8Array(opts.audio),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const json = await readBoundedExternalJson<{
        results?: {
          channels?: Array<{
            detected_language?: unknown;
            alternatives?: Array<{ transcript?: unknown }>;
          }>;
        };
      }>(resp, MAX_STT_RESPONSE_BYTES, 'Deepgram STT response');
      const ch = json?.results?.channels?.[0];
      const transcript = typeof ch?.alternatives?.[0]?.transcript === 'string' ? ch.alternatives[0].transcript : '';
      const detectedLang =
        (typeof ch?.detected_language === 'string' && ch.detected_language.trim()) ||
        (language && language.toLowerCase() !== 'auto' ? language : undefined);
      return {
        ok: true,
        text: cleanSttTranscript(transcript),
        ...(detectedLang ? { language: detectedLang } : {}),
        provider: 'deepgram',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (isFishAsr) {
    try {
      const resp = await executeExternalFetchWithRetry(
        async () => {
          const form = new FormData();
          form.append('audio', new Blob([new Uint8Array(opts.audio)], { type: mimeType }), filename);
          if (language && language.toLowerCase() !== 'auto') {
            form.append('language', language);
          }
          return await fetchFn(endpoint, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
              ...sttExtraHeaders,
              ...(cfg.headers ?? {}),
            },
            body: form as unknown as RequestInit['body'],
            signal,
          });
        },
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const rawText = await readBoundedExternalText(resp, MAX_STT_RESPONSE_BYTES, 'Fish ASR response');
      let parsedText = rawText;
      let detectedLang: string | undefined = language && language.toLowerCase() !== 'auto' ? language : undefined;
      try {
        const json = JSON.parse(rawText) as { text?: unknown; language?: unknown };
        if (typeof json.text === 'string') parsedText = json.text;
        if (typeof json.language === 'string' && json.language.trim()) detectedLang = json.language.trim();
      } catch {
        // plain text
      }
      return {
        ok: true,
        text: cleanSttTranscript(parsedText),
        ...(detectedLang ? { language: detectedLang } : {}),
        provider: 'fish',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (isOpenRouterStt) {
    const targetOrUrl = endpoint.endsWith('/audio/transcriptions')
      ? endpoint
      : `${endpoint.replace(/\/+$/, '')}/audio/transcriptions`;
    const orHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...sttExtraHeaders,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...(cfg.headers ?? {}),
    };
    const orBody: Record<string, unknown> = {
      model: cfg.model?.trim() || 'openai/whisper-large-v3',
      input_audio: {
        data: opts.audio.toString('base64'),
        format: ext,
      },
      ...(language && language.toLowerCase() !== 'auto' ? { language } : {}),
    };
    try {
      const resp = await executeExternalFetchWithRetry(
        () =>
          fetchFn(targetOrUrl, {
            method: 'POST',
            headers: orHeaders,
            body: JSON.stringify(orBody),
            signal,
          }),
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const rawText = await readBoundedExternalText(resp, MAX_STT_RESPONSE_BYTES, 'OpenRouter STT response');
      let parsedText = rawText;
      let detectedLang: string | undefined = language || undefined;
      try {
        const json = JSON.parse(rawText) as { text?: unknown; language?: unknown };
        if (typeof json.text === 'string') parsedText = json.text;
        if (typeof json.language === 'string' && json.language.trim()) detectedLang = json.language.trim();
      } catch {
        // plain text
      }
      return {
        ok: true,
        text: cleanSttTranscript(parsedText),
        ...(detectedLang ? { language: detectedLang } : {}),
        provider: sttProviderId || 'openrouter',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (isElevenStt) {
    try {
      const resp = await executeExternalFetchWithRetry(
        async () => {
          const form = new FormData();
          form.append('file', new Blob([new Uint8Array(opts.audio)], { type: mimeType }), filename);
          form.append('model_id', cfg.model?.trim() || 'scribe_v1');
          if (language && language.toLowerCase() !== 'auto') {
            form.append('language_code', language);
          }
          return await fetchFn(endpoint, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              ...(authToken ? { 'xi-api-key': authToken } : {}),
              ...sttExtraHeaders,
              ...(cfg.headers ?? {}),
            },
            body: form as unknown as RequestInit['body'],
            signal,
          });
        },
        retryOpts,
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        await resp.body?.cancel?.().catch(() => {});
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const json = await readBoundedExternalJson<{ text?: unknown; language_code?: unknown }>(
        resp,
        MAX_STT_RESPONSE_BYTES,
        'ElevenLabs STT response',
      );
      return {
        ok: true,
        text: cleanSttTranscript(typeof json.text === 'string' ? json.text : ''),
        ...(typeof json.language_code === 'string' && json.language_code.trim()
          ? { language: json.language_code.trim() }
          : language && language.toLowerCase() !== 'auto'
            ? { language }
            : {}),
        provider: 'elevenlabs',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const targetEndpoint = isCodexDictation
    ? endpoint.replace(/\/codex\/?$/i, '').replace(/\/+$/, '').endsWith('/transcribe')
      ? endpoint
      : 'https://chatgpt.com/backend-api/transcribe'
    : endpoint;

  const headers: Record<string, string> = isCodexDictation && authToken
    ? buildCodexOAuthHeaders(authToken, chatgptAccountId)
    : {
        Accept: 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        ...sttExtraHeaders,
        ...(cfg.headers ?? {}),
      };

  try {
    const resp = await executeExternalFetchWithRetry(
      async () => {
        const freshForm = new FormData();
        freshForm.append(
          'file',
          new Blob([new Uint8Array(opts.audio)], { type: mimeType }),
          isCodexDictation ? `audio.${ext}` : filename,
        );
        if (!isCodexDictation && cfg.model?.trim()) {
          freshForm.append('model', cfg.model.trim());
        }
        if (language && language.toLowerCase() !== 'auto') {
          freshForm.append('language', language);
        }
        if (!isCodexDictation) {
          freshForm.append('response_format', 'json');
        }
        return await fetchFn(targetEndpoint, {
          method: 'POST',
          headers,
          body: freshForm as unknown as RequestInit['body'],
          signal,
        });
      },
      retryOpts,
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      await resp.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status: resp.status,
        error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
      };
    }
    const rawText = await readBoundedExternalText(resp, MAX_STT_RESPONSE_BYTES, 'STT response');
    let parsedText = rawText;
    let detectedLang: string | undefined = language || undefined;
    try {
      const json = JSON.parse(rawText) as { text?: unknown; language?: unknown };
      if (typeof json.text === 'string') parsedText = json.text;
      if (typeof json.language === 'string' && json.language.trim()) detectedLang = json.language.trim();
    } catch {
      // treat as plain text transcript
    }
    const cleaned = cleanSttTranscript(parsedText);
    return {
      ok: true,
      text: cleaned,
      ...(detectedLang ? { language: detectedLang } : {}),
      provider: cfg.provider || 'openai',
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function transcribeAudio(
  dataDir: string,
  opts: {
    audio: Buffer;
    mimeType?: string;
    filename?: string;
    language?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    lookupFn?: DnsLookupFn;
    resolveOAuthToken?: ExternalOAuthResolver;
    onError?: (err: string) => void;
  },
): Promise<{ text: string; language?: string; provider: string } | null> {
  const cfg = readSpeechConfig(dataDir);
  if (!cfg || cfg.enabled === false) {
    return null;
  }
  const candidates: SpeechFileConfig[] = [];
  if (cfg.endpoint?.trim()) {
    candidates.push(cfg);
  }
  if (Array.isArray(cfg.fallbacks)) {
    for (const fb of cfg.fallbacks) {
      if (fb && fb.enabled !== false && fb.endpoint?.trim()) {
        candidates.push({ ...fb, version: cfg.version });
      }
    }
  }
  if (candidates.length === 0) {
    return null;
  }

  const totalBudgetMs = opts.timeoutMs ?? 60_000;
  const deadlineMs = Date.now() + totalBudgetMs;
  let lastError = 'STT failed';
  for (let i = 0; i < candidates.length; i++) {
    if (opts.signal?.aborted) break;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= (i > 0 ? 500 : 0)) break;
    const attemptTimeoutMs = computeCandidateAttemptTimeoutMs(remainingMs, candidates.length - i, {
      maxSingleMs: 45_000,
      maxMultiMs: 30_000,
      minMultiMs: 10_000,
    });
    const candidateCfg = candidates[i]!;
    const result = await transcribeAudioDirect(candidateCfg, {
      ...opts,
      timeoutMs: attemptTimeoutMs,
      retryOn5xx: i === candidates.length - 1,
      retryOn429: i === candidates.length - 1,
      dataDir,
    });
    if (result.ok) {
      return {
        text: result.text,
        ...(result.language ? { language: result.language } : {}),
        provider: result.provider,
      };
    }
    lastError = result.error;
    if (opts.signal?.aborted) break;
  }
  if (!opts.signal?.aborted) {
    opts.onError?.(lastError);
    if (process.env.VITEST !== 'true') {
      // eslint-disable-next-line no-console
      console.error('[rokbot-voice] STT failed:', lastError);
    }
  }
  return null;
}
