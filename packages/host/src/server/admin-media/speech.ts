import type { HostDatabase } from '../../storage/db.js';
import type { SpeechFileConfig, VoiceCandidateConfig, VoiceFileConfig } from '../external-services.js';
import { deriveMediaEndpointForProvider, getMediaProviderDescriptor } from '../media-provider-registry.js';
import { resolveMediaSectionFromModelProvider } from './section-resolution.js';
import { getResolvedConnections, normalizeCustomHeaders, normalizeMediaConfig } from './sections.js';

function mapRawVoiceCandidates(
  rawList: unknown,
  defaultProvider: string,
): VoiceCandidateConfig[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
    .map((c) => {
      const refVal = String(c.referenceId || c.voice || c.id || '').trim();
      const id = String(c.id || refVal).trim();
      const name = String(c.name || id).trim();
      const langs = Array.isArray(c.languages) ? c.languages.map(String).filter(Boolean) : undefined;
      const tags = Array.isArray(c.tags)
        ? c.tags.map(String).filter(Boolean)
        : Array.isArray(c.keywords)
          ? c.keywords.map(String).filter(Boolean)
          : undefined;
      const provider = String(c.provider || defaultProvider || 'openai');
      const refId =
        typeof c.referenceId === 'string' && c.referenceId.trim()
          ? c.referenceId.trim()
          : refVal;
      const voice =
        typeof c.voice === 'string' && c.voice.trim()
          ? c.voice.trim()
          : refVal;
      return {
        id,
        name,
        provider,
        ...(refId ? { referenceId: refId } : {}),
        voice,
        ...(langs && langs.length > 0 ? { languages: langs } : {}),
        ...(tags && tags.length > 0 ? { keywords: tags } : {}),
      };
    })
    .filter((c) => c.id.length > 0);
}

function toSpeechEntry(stt: Record<string, unknown>): Omit<SpeechFileConfig, 'fallbacks' | 'version'> | null {
  const provider = typeof stt.provider === 'string' ? stt.provider.trim() : '';
  const providerId = typeof stt.providerId === 'string' ? stt.providerId.trim() : '';
  const oauthAccountId = typeof stt.oauthAccountId === 'string' ? stt.oauthAccountId.trim() : '';
  const endpoint =
    (typeof stt.endpoint === 'string' && stt.endpoint.trim()) ||
    (typeof stt.baseUrl === 'string' && stt.baseUrl.trim()) ||
    '';
  const apiKey = typeof stt.apiKey === 'string' ? stt.apiKey.trim() : '';
  if (provider === 'host-native' && !providerId && !endpoint && !oauthAccountId) {
    return null;
  }
  if (!endpoint && !oauthAccountId && !providerId) {
    return null;
  }
  const headers = normalizeCustomHeaders(stt.headers);
  return {
    enabled: stt.enabled !== false,
    ...(provider ? { provider } : {}),
    ...(providerId ? { providerId } : {}),
    ...(oauthAccountId ? { oauthAccountId } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(apiKey && !oauthAccountId ? { apiKey } : {}),
    ...(headers ? { headers } : {}),
    ...(typeof stt.model === 'string' && stt.model.trim() ? { model: stt.model.trim() } : {}),
    ...(typeof stt.language === 'string' && stt.language.trim() ? { language: stt.language.trim() } : {}),
  };
}

function toTtsEntry(tts: Record<string, unknown>): NonNullable<VoiceFileConfig['tts']> | null {
  const provider = typeof tts.provider === 'string' ? tts.provider.trim().toLowerCase() : '';
  const providerId = typeof tts.providerId === 'string' ? tts.providerId.trim() : '';
  const oauthAccountId = typeof tts.oauthAccountId === 'string' ? tts.oauthAccountId.trim() : '';
  const rawEndpoint =
    (typeof tts.endpoint === 'string' && tts.endpoint.trim()) ||
    (typeof tts.baseUrl === 'string' && tts.baseUrl.trim()) ||
    '';
  const apiKey = typeof tts.apiKey === 'string' ? tts.apiKey.trim() : '';
  if (provider === 'host-native' && !providerId && !rawEndpoint && !oauthAccountId) {
    return null;
  }
  if (!rawEndpoint && !oauthAccountId && !providerId) {
    return null;
  }

  let endpoint = rawEndpoint;
  const isOpenRouterTts = provider === 'openrouter' || /openrouter\.ai/i.test(rawEndpoint);
  if (rawEndpoint && isOpenRouterTts && !/\/(?:audio\/speech|tts|text-to-speech)\/?$/i.test(rawEndpoint)) {
    const cleanEp = rawEndpoint.replace(/\/+$/, '');
    endpoint = /^https?:\/\/(?:www\.)?openrouter\.ai$/i.test(cleanEp)
      ? 'https://openrouter.ai/api/v1/audio/speech'
      : deriveMediaEndpointForProvider('tts', 'openrouter', cleanEp).endpoint;
  }

  let referenceId = typeof tts.referenceId === 'string' ? tts.referenceId.trim() : '';
  let voice = typeof tts.voice === 'string' ? tts.voice.trim() : '';
  const desc = getMediaProviderDescriptor(provider);
  if (desc?.tts?.clearRedundantVoice) {
    if (!referenceId && voice && voice !== 'alloy') {
      referenceId = voice;
    }
    if (referenceId && (voice === 'alloy' || voice === referenceId)) {
      voice = '';
    }
  }

  const headers = normalizeCustomHeaders(tts.headers);
  return {
    enabled: tts.enabled !== false,
    ...(provider ? { provider } : {}),
    ...(providerId ? { providerId } : {}),
    ...(oauthAccountId ? { oauthAccountId } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(apiKey && !oauthAccountId ? { apiKey } : {}),
    ...(headers ? { headers } : {}),
    ...(typeof tts.model === 'string' && tts.model.trim() ? { model: tts.model.trim() } : {}),
    ...(referenceId ? { referenceId } : {}),
    voice,
    ...(typeof tts.speed === 'number' && Number.isFinite(tts.speed) ? { speed: tts.speed } : {}),
    ...(typeof tts.latency === 'string' && tts.latency.trim() ? { latency: tts.latency.trim() } : {}),
    ...(typeof tts.timeoutMs === 'number' && Number.isFinite(tts.timeoutMs) ? { timeoutMs: tts.timeoutMs } : {}),
  };
}

export function resolveSpeechConfig(db: HostDatabase): SpeechFileConfig | null {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  if (!raw || !raw.stt || typeof raw.stt !== 'object' || Array.isArray(raw.stt)) {
    return null;
  }
  const cur = normalizeMediaConfig(raw);
  const sttSec = resolveMediaSectionFromModelProvider(
    db,
    'stt',
    (cur.stt ?? {}) as Record<string, unknown>,
    {},
  );
  if (sttSec.enabled === false) {
    return null;
  }
  const conns = getResolvedConnections(sttSec);
  const entries = conns
    .filter((c) => c.enabled !== false)
    .map((c) => toSpeechEntry(c))
    .filter((e): e is NonNullable<typeof e> => e !== null);
  if (entries.length === 0) {
    return null;
  }
  const primary = entries[0]!;
  const fallbacks = entries.slice(1);
  return {
    version: 1,
    ...primary,
    enabled: true,
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

export function resolveVoiceConfig(db: HostDatabase): VoiceFileConfig | null {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const hasTts = Boolean(raw && raw.tts && typeof raw.tts === 'object' && !Array.isArray(raw.tts));
  const hasRt = Boolean(
    raw && raw.realtimeVoice && typeof raw.realtimeVoice === 'object' && !Array.isArray(raw.realtimeVoice),
  );
  if (!hasTts && !hasRt) {
    return null;
  }
  const cur = normalizeMediaConfig(raw);
  const rt = resolveMediaSectionFromModelProvider(
    db,
    'realtimeVoice',
    (cur.realtimeVoice ?? {}) as Record<string, unknown>,
    {},
  );
  const ttsSec = resolveMediaSectionFromModelProvider(
    db,
    'tts',
    (cur.tts ?? {}) as Record<string, unknown>,
    {},
  );
  const conns = getResolvedConnections(ttsSec);
  const ttsEntries = conns
    .filter((c) => c.enabled !== false)
    .map((c) => toTtsEntry(c))
    .filter((e): e is NonNullable<typeof e> => e !== null);

  const primaryTts = ttsEntries[0] ?? toTtsEntry(ttsSec);
  if (!primaryTts) {
    return null;
  }
  const ttsFallbacks = ttsEntries.slice(1);
  const primaryProvider = primaryTts.provider || 'openai';
  const primaryProviderId = primaryTts.providerId || '';

  let candidates = mapRawVoiceCandidates(ttsSec.voiceCandidates, primaryProvider);
  if (candidates.length === 0) {
    const fetchedCache = db.getJsonScope<Record<string, { voices?: unknown }>>('media_fetched_voices', {});
    const cacheKey = primaryProviderId || primaryProvider;
    const entry =
      (cacheKey ? fetchedCache[cacheKey] : undefined) ??
      fetchedCache[primaryProvider] ??
      fetchedCache.default ??
      (primaryProvider === 'fish' ? fetchedCache.fish : undefined);
    if (entry?.voices) {
      candidates = mapRawVoiceCandidates(entry.voices, primaryProvider);
    }
  }

  const enabled = hasRt && typeof (raw.realtimeVoice as Record<string, unknown>).enabled === 'boolean'
    ? rt.enabled !== false
    : ttsSec.enabled !== false;

  return {
    version: 1,
    enabled,
    tts: {
      ...primaryTts,
      enabled: ttsSec.enabled !== false,
    },
    ...(ttsFallbacks.length > 0 ? { ttsFallbacks } : {}),
    ...(candidates.length > 0 ? { selection: { enabled: true, candidates } } : {}),
  };
}
