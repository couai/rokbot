import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildCodexOAuthHeaders, classifyModelModality } from '../kernel/model-catalog.js';
import type { FetchLike } from '../kernel/providers/types.js';
import { fetchWithTransientRetry, retryTransientAsync } from '../util/fetch-retry.js';
import { isBlockedIpv4, isBlockedIpv6, isBlockedWebDnsAddress } from './link-preview.js';
import {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getMediaProviderDescriptor,
  getSupportedImageAdapters,
  resolveMediaProviderId,
} from './media-provider-registry.js';
import {
  PcmResampler,
  VOICE_PCM_OUTPUT_SAMPLE_RATE,
  WavStreamDecoder,
  parseSampleRateHeader,
} from './voice-stream-audio.js';

export type ExternalOAuthResolver = (
  accountId: string,
  opts?: { forceRefresh?: boolean },
) => Promise<{
  token: string;
  oauthProviderId: string;
  chatgptAccountId?: string | null;
}>;

// Registrations belong to live servers, independent of cached configuration files.
// A replacement may start before its predecessor stops, in either teardown order.
function resolverRegistry<T>() {
  const byDir = new Map<string, Array<{ token: symbol; resolver: T }>>();
  return {
    register(dataDir: string, resolver: T): symbol {
      const key = path.resolve(dataDir);
      const entries = byDir.get(key) ?? [];
      const token = Symbol();
      entries.push({ token, resolver });
      byDir.set(key, entries);
      return token;
    },
    unregister(dataDir: string, token: symbol): void {
      const key = path.resolve(dataDir);
      const entries = byDir.get(key);
      if (!entries) return;
      const index = entries.findIndex((entry) => entry.token === token);
      if (index !== -1) entries.splice(index, 1);
      if (!entries.length) byDir.delete(key);
    },
    get(dataDir: string): T | undefined {
      return byDir.get(path.resolve(dataDir))?.at(-1)?.resolver;
    },
  };
}

const oauthResolvers = resolverRegistry<ExternalOAuthResolver>();
export const registerExternalOAuthResolver = oauthResolvers.register;
export const unregisterExternalOAuthResolver = oauthResolvers.unregister;
const getExternalOAuthResolver = oauthResolvers.get;

export interface ExternalAdminMediaResolver {
  getVoiceConfig(): VoiceFileConfig | null;
  getSpeechConfig(): SpeechFileConfig | null;
  getMediaConfig(fileFallback: MediaFileConfig | null): MediaFileConfig | null;
  getWebServicesConfig(fileFallback: WebServicesFileConfig | null): WebServicesFileConfig | null;
  getCodexDriverModel?(providerId?: string): string | null;
}

const adminMediaResolvers = resolverRegistry<ExternalAdminMediaResolver>();
export const registerExternalAdminMediaResolver = adminMediaResolvers.register;
export const unregisterExternalAdminMediaResolver = adminMediaResolvers.unregister;
const getExternalAdminMediaResolver = adminMediaResolvers.get;

interface CachedJsonEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

const configCache = new Map<string, CachedJsonEntry<unknown>>();

function readJsonCached<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) {
      configCache.delete(filePath);
      return fallback;
    }
    const stat = fs.statSync(filePath);
    const cached = configCache.get(filePath) as CachedJsonEntry<T> | undefined;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as T;
    configCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value: parsed });
    return parsed;
  } catch {
    return fallback;
  }
}

export type TtsStreamFormat = 'wav' | 'pcm' | 'mp3';

export type VoiceTtsStreamChunk =
  | { kind: 'pcm'; data: Buffer }
  | { kind: 'mp3'; data: Buffer; contentType: string };

const providerStreamFormatCache = new Map<string, TtsStreamFormat>();

export function clearExternalServiceConfigCache(): void {
  configCache.clear();
  providerStreamFormatCache.clear();
}

/* -------------------------------------------------------------------------- */
/*                                 voice.json                                 */
/* -------------------------------------------------------------------------- */

export interface VoiceCandidateConfig {
  id: string;
  name: string;
  provider?: string;
  referenceId?: string;
  voice?: string;
  keywords?: string[];
  languages?: string[];
}

export interface VoiceFileConfig {
  version?: number;
  enabled?: boolean;
  tts?: {
    enabled?: boolean;
    provider?: string;
    endpoint?: string;
    model?: string;
    referenceId?: string;
    voice?: string;
    apiKeySource?: string;
    apiKey?: string;
    providerId?: string;
    oauthAccountId?: string;
    speed?: number;
    latency?: string;
    timeoutMs?: number;
    headers?: Record<string, string>;
  };
  ttsFallbacks?: Array<NonNullable<VoiceFileConfig['tts']>>;
  selection?: {
    enabled?: boolean;
    candidates?: VoiceCandidateConfig[];
  };
}

export interface VoiceOptionItem {
  id: string;
  name: string;
  language?: string;
  keywords?: string[];
  referenceId?: string;
  voice?: string;
  previewText: string;
}

const DEFAULT_VOICE_OPTIONS: VoiceOptionItem[] = [
  { id: 'alloy', name: 'Alloy', language: 'en', previewText: 'Hello, I am Alloy.' },
  { id: 'nova', name: 'Nova', language: 'en', previewText: 'Hi there, I am Nova.' },
  { id: 'shimmer', name: 'Shimmer', language: 'zh', previewText: '你好，我是 Shimmer。' },
  { id: 'echo', name: 'Echo', language: 'en', previewText: 'Echo ready for voice chat.' },
];

export function readVoiceConfig(dataDir: string): VoiceFileConfig | null {
  const resolver = getExternalAdminMediaResolver(dataDir);
  if (resolver) {
    const live = resolver.getVoiceConfig();
    if (live) return live;
  }
  return readJsonCached<VoiceFileConfig | null>(path.join(dataDir, 'voice.json'), null);
}

export function isVoiceCallsEnabled(dataDir: string): boolean {
  return readVoiceConfig(dataDir)?.enabled === true;
}

export function isTtsConfigured(dataDir: string): boolean {
  const cfg = readVoiceConfig(dataDir);
  if (cfg?.tts?.enabled !== false) {
    if (cfg?.tts?.endpoint?.trim()) {
      return true;
    }
    if (Array.isArray(cfg?.ttsFallbacks) && cfg!.ttsFallbacks!.some((f) => f && f.enabled !== false && f.endpoint?.trim())) {
      return true;
    }
  }
  const envUrl = process.env.ROKBOT_TTS_URL?.trim();
  if (envUrl && !['0', 'off', 'false'].includes(envUrl.toLowerCase())) {
    return true;
  }
  return false;
}

export function isSttConfigured(dataDir: string): boolean {
  const cfg = readSpeechConfig(dataDir);
  if (!cfg || cfg.enabled === false) return false;
  if (cfg.endpoint?.trim()) return true;
  return Boolean(Array.isArray(cfg.fallbacks) && cfg.fallbacks.some((f) => f && f.enabled !== false && f.endpoint?.trim()));
}

export function isImageGenConfigured(dataDir: string): boolean {
  const cfg = readMediaConfig(dataDir);
  if (!cfg || !Array.isArray(cfg.providers) || !Array.isArray(cfg.models)) {
    return false;
  }
  const supportedImageAdapters = getSupportedImageAdapters();
  const providerIds = new Set<string>();
  for (const p of cfg.providers) {
    if (!p || typeof p.id !== 'string' || p.enabled === false) continue;
    if (!supportedImageAdapters.has(p.adapter)) continue;
    if (!p.baseUrl || isUnreachableLocalSidecarUrl(p.baseUrl)) continue;
    providerIds.add(p.id);
  }
  return cfg.models.some((m) => m && m.enabled !== false && m.kind === 'image' && providerIds.has(m.providerId));
}

export function isVideoGenConfigured(dataDir: string): boolean {
  const cfg = readMediaConfig(dataDir);
  if (!cfg || !Array.isArray(cfg.providers) || !Array.isArray(cfg.models)) {
    return false;
  }
  const providerIds = new Set<string>();
  for (const p of cfg.providers) {
    if (!p || typeof p.id !== 'string' || p.enabled === false) continue;
    if (!p.baseUrl || isUnreachableLocalSidecarUrl(p.baseUrl)) continue;
    providerIds.add(p.id);
  }
  return cfg.models.some((m) => m && m.enabled !== false && m.kind === 'video' && providerIds.has(m.providerId));
}

export function getConfiguredMediaCapabilities(dataDir: string): {
  tts: boolean;
  stt: boolean;
  image: boolean;
  video: boolean;
} {
  return {
    tts: isTtsConfigured(dataDir),
    stt: isSttConfigured(dataDir),
    image: isImageGenConfigured(dataDir),
    video: isVideoGenConfigured(dataDir),
  };
}

export function getVoiceOptions(dataDir: string): {
  automatic: boolean;
  voices: VoiceOptionItem[];
  speed: { min: number; max: number; default: number };
  speeds: number[];
  defaults: { voiceId: string; speed: number };
} {
  const cfg = readVoiceConfig(dataDir);
  const candidates = Array.isArray(cfg?.selection?.candidates) ? cfg!.selection!.candidates! : [];
  const rawDefaultSpeed =
    typeof cfg?.tts?.speed === 'number' && Number.isFinite(cfg.tts.speed)
      ? Math.round(Math.max(0.5, Math.min(2.0, cfg.tts.speed)) * 100) / 100
      : 1.0;

  if (candidates.length > 0) {
    const voices: VoiceOptionItem[] = candidates
      .filter((c) => c && typeof c.id === 'string' && c.id.trim().length > 0)
      .map((c) => {
        const lang = Array.isArray(c.languages) && c.languages[0] ? String(c.languages[0]) : undefined;
        const name = String(c.name || c.id).trim();
        const isZh = lang ? lang.toLowerCase().startsWith('zh') : /[\u4e00-\u9fff]/.test(name);
        return {
          id: c.id.trim(),
          name,
          ...(lang ? { language: lang } : {}),
          ...(Array.isArray(c.keywords) && c.keywords.length > 0 ? { keywords: c.keywords } : {}),
          ...(typeof c.referenceId === 'string' && c.referenceId ? { referenceId: c.referenceId } : {}),
          ...(typeof c.voice === 'string' && c.voice ? { voice: c.voice } : {}),
          previewText: isZh ? `你好，我是${name}。` : `Hello, I am ${name}.`,
        };
      });

    if (voices.length > 0) {
      const configuredRef = cfg?.tts?.referenceId?.trim() || cfg?.tts?.voice?.trim() || '';
      const matchedDefault = configuredRef
        ? voices.find((v) => v.id === configuredRef || v.referenceId === configuredRef || v.voice === configuredRef)
        : undefined;
      return {
        automatic: cfg?.selection?.enabled !== false,
        voices,
        speed: { min: 0.5, max: 2.0, default: rawDefaultSpeed },
        speeds: [0.75, 1.0, 1.25, 1.5],
        defaults: {
          voiceId: matchedDefault?.id ?? voices[0]!.id,
          speed: rawDefaultSpeed,
        },
      };
    }
  }

  const fallbackDefault = cfg?.tts?.voice?.trim() || cfg?.tts?.referenceId?.trim() || 'alloy';
  return {
    automatic: cfg?.selection?.enabled !== false,
    voices: DEFAULT_VOICE_OPTIONS,
    speed: { min: 0.5, max: 2.0, default: rawDefaultSpeed },
    speeds: [0.75, 1.0, 1.25, 1.5],
    defaults: { voiceId: fallbackDefault, speed: rawDefaultSpeed },
  };
}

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
const OPENROUTER_FISH_PLACEHOLDER_VOICES = new Set(['default', 'auto', ...LEGACY_BUILTIN_VOICES]);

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
      if (!OPENROUTER_FISH_PLACEHOLDER_VOICES.has(needleLower)) {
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
  if (isOpenRouterFish && OPENROUTER_FISH_PLACEHOLDER_VOICES.has(fallbackVoice.toLowerCase())) {
    return {
      provider: connProvider,
      referenceId: OPENROUTER_FISH_PLACEHOLDER_VOICES.has(fallbackRef.toLowerCase()) ? '' : fallbackRef,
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

async function readErrorSnippet(resp: Response): Promise<string> {
  try {
    const raw = (await resp.text()).replace(/\s+/g, ' ').trim();
    return raw.slice(0, 200);
  } catch {
    return '';
  }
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

function isRiffWavePrefix(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WAVE'
  );
}

function isMp3MagicPrefix(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    return true; // ID3v2
  }
  return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0; // MPEG audio frame sync
}

interface TtsBodyOptions {
  overrideVoice?: string | null;
  includeSpeed?: boolean;
}

interface ResolvedTtsRequestParams {
  fetchFn: FetchLike;
  targetEndpoint: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  isFish: boolean;
  isElevenLabs: boolean;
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
}

async function resolveTtsRequestParams(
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
): Promise<{ ok: true; params: ResolvedTtsRequestParams } | { ok: false; error: string; status?: number }> {
  const endpoint = cfg?.tts?.endpoint?.trim();
  if (!cfg || !endpoint) {
    return { ok: false, error: 'TTS endpoint is not configured' };
  }
  if (!opts.text?.trim()) {
    return { ok: false, error: 'TTS text is empty' };
  }
  if (opts.signal?.aborted) {
    return { ok: false, error: 'Request aborted' };
  }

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
      const resolved = await resolver(cfg.tts.oauthAccountId);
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
  const timeoutMs =
    typeof cfg.tts?.timeoutMs === 'number' && cfg.tts.timeoutMs >= 1000 ? cfg.tts.timeoutMs : 30_000;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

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
  const resolvedVoice =
    isOpenRouterFish &&
    !target.matchedCandidate &&
    OPENROUTER_FISH_PLACEHOLDER_VOICES.has(rawResolvedVoice.toLowerCase())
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
        : endpoint;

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
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...extraHeaders,
          ...(cfg.tts?.headers ?? {}),
        };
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
    !(isOpenRouterFish && OPENROUTER_FISH_PLACEHOLDER_VOICES.has(rawOrDefaultVoice.toLowerCase()))
      ? rawOrDefaultVoice
      : null;
  const providerKey = `${isFish ? 'fish' : isElevenLabs ? 'elevenlabs' : isOpenRouterTts ? 'openrouter' : target.provider || 'openai'}\0${targetEndpoint}\0${modelName}`;

  const makeBody = (format: TtsStreamFormat, bodyOpts?: TtsBodyOptions) => {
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

  return {
    ok: true,
    params: {
      fetchFn,
      targetEndpoint,
      headers,
      signal,
      isFish,
      isElevenLabs,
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
    },
  };
}

function getPreferredStreamFormats(params: ResolvedTtsRequestParams): TtsStreamFormat[] {
  if (params.isElevenLabs) return ['mp3'];
  const cached = providerStreamFormatCache.get(params.providerKey);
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

async function fetchTtsWith429Retry(
  params: ResolvedTtsRequestParams,
  format: TtsStreamFormat,
  bodyOpts?: TtsBodyOptions,
): Promise<Response> {
  let resp: Response | null = null;
  for (let attempt = 0; attempt <= TTS_RATE_LIMIT_RETRY_DELAYS_MS.length; attempt += 1) {
    resp = await fetchWithTransientRetry(
      params.fetchFn,
      params.targetEndpoint,
      {
        method: 'POST',
        headers: params.headers,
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

async function fetchTtsWithSmartFallback(
  params: ResolvedTtsRequestParams,
  format: TtsStreamFormat,
): Promise<{ resp: Response; detail: string; usedVoice: string }> {
  let resp = await fetchTtsWith429Retry(params, format);
  if (resp.ok) {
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

function normalizeAudioMimeType(rawMime: string, fallback = 'audio/mpeg'): string {
  const ct = rawMime.toLowerCase().split(';')[0]!.trim();
  if (ct.includes('wav')) return 'audio/wav';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'audio/mpeg';
  if (ct.includes('ogg')) return 'audio/ogg';
  if (ct.includes('opus')) return 'audio/opus';
  if (ct.includes('flac')) return 'audio/flac';
  if (ct.includes('mp4') || ct.includes('m4a')) return 'audio/mp4';
  if (ct.includes('pcm') || ct.includes('raw')) return ct || 'audio/pcm';
  if (ct.startsWith('audio/')) return ct;
  return fallback;
}

function extractJsonAudioPayload(json: unknown):
  | { kind: 'url'; url: string }
  | { kind: 'buffer'; buffer: Buffer; contentType: string }
  | null {
  if (!json || typeof json !== 'object') return null;
  const obj = json as {
    url?: unknown;
    audio_url?: unknown;
    audio?: unknown;
    audio_base64?: unknown;
    media_type?: unknown;
    mime_type?: unknown;
    content_type?: unknown;
    data?: Array<{ url?: unknown; b64_json?: unknown }>;
  };
  const dlUrl =
    (typeof obj.url === 'string' && obj.url.trim()) ||
    (typeof obj.audio_url === 'string' && obj.audio_url.trim()) ||
    (typeof obj.data?.[0]?.url === 'string' && obj.data[0].url.trim()) ||
    '';
  if (dlUrl) {
    return { kind: 'url', url: dlUrl };
  }
  const rawB64 =
    (typeof obj.audio === 'string' && obj.audio.trim()) ||
    (typeof obj.audio_base64 === 'string' && obj.audio_base64.trim()) ||
    (typeof obj.data?.[0]?.b64_json === 'string' && obj.data[0].b64_json.trim()) ||
    '';
  if (!rawB64) return null;
  const dataUrlMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(rawB64);
  const b64Body = (dataUrlMatch ? dataUrlMatch[2]! : rawB64).replace(/\s+/g, '');
  const buf = Buffer.from(b64Body, 'base64');
  if (buf.length === 0) return null;
  const rawMime =
    (dataUrlMatch ? dataUrlMatch[1]! : '') ||
    (typeof obj.media_type === 'string' ? obj.media_type : '') ||
    (typeof obj.mime_type === 'string' ? obj.mime_type : '') ||
    (typeof obj.content_type === 'string' ? obj.content_type : '');
  return {
    kind: 'buffer',
    buffer: buf,
    contentType: rawMime ? normalizeAudioMimeType(rawMime) : 'audio/mpeg',
  };
}

/**
 * Stream a TTS HTTP response body into 24kHz mono PCM16 chunks, or automatically yield
 * an MP3 chunk if the server sends compressed audio (either via content-type or ID3/MPEG magic).
 */
export async function* streamTtsResponseToChunks(
  resp: Response,
  opts: {
    signal?: AbortSignal;
    onDetectedMp3?: () => void;
    fallbackSampleRate?: number;
  } = {},
): AsyncGenerator<VoiceTtsStreamChunk> {
  const rawCt = (resp.headers.get('content-type') ?? '').toLowerCase();
  const audioMediaHeader = (resp.headers.get('x-audio-media-type') ?? '').toLowerCase();
  const effectiveMediaCt = audioMediaHeader || rawCt;
  const baseCt = effectiveMediaCt.split(';')[0]!.trim();

  if (rawCt.includes('text/')) {
    const snippet = (await resp.text().catch(() => '')).slice(0, 160);
    throw new Error(`TTS returned non-audio response (${rawCt}): ${snippet}`);
  }

  const isExplicitCompressed =
    effectiveMediaCt.includes('mpeg') ||
    effectiveMediaCt.includes('mp3') ||
    effectiveMediaCt.includes('ogg') ||
    effectiveMediaCt.includes('aac') ||
    effectiveMediaCt.includes('opus') ||
    effectiveMediaCt.includes('flac') ||
    effectiveMediaCt.includes('mp4');

  if (isExplicitCompressed) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0) throw new Error('TTS returned empty audio buffer');
    opts.onDetectedMp3?.();
    yield { kind: 'mp3', data: buf, contentType: baseCt || 'audio/mpeg' };
    return;
  }

  const isExplicitRawPcm =
    effectiveMediaCt.includes('audio/pcm') ||
    effectiveMediaCt.includes('audio/x-pcm') ||
    effectiveMediaCt.includes('audio/raw');
  const fallbackRate = opts.fallbackSampleRate ?? parseSampleRateHeader(resp.headers) ?? VOICE_PCM_OUTPUT_SAMPLE_RATE;

  const hasReadableStream = Boolean(resp.body && typeof resp.body.getReader === 'function');
  const decoder = new WavStreamDecoder({ fallbackSampleRate: fallbackRate });
  let resampler: PcmResampler | null = null;
  let sniffed = false;
  let sniffBuf: Buffer = Buffer.alloc(0);
  let collectedMp3: Buffer[] | null = null;
  let yieldedAny = false;

  const emitRaw = (chunk: Buffer): Buffer | null => {
    const pcmChunk = decoder.push(chunk);
    if (decoder.format && !resampler) {
      resampler = new PcmResampler(decoder.format, VOICE_PCM_OUTPUT_SAMPLE_RATE);
    }
    if (resampler && pcmChunk.length > 0) {
      const out = resampler.push(pcmChunk);
      if (out.length > 0) return out;
    }
    return null;
  };

  if (hasReadableStream) {
    const reader = resp.body!.getReader();
    try {
      while (true) {
        opts.signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (!buf.length) continue;

        if (collectedMp3) {
          collectedMp3.push(buf);
          continue;
        }

        if (!sniffed) {
          sniffBuf = sniffBuf.length ? Buffer.concat([sniffBuf, buf]) : buf;
          if (sniffBuf.length < 12) continue;
          sniffed = true;
          if (!isExplicitRawPcm && !isRiffWavePrefix(sniffBuf) && isMp3MagicPrefix(sniffBuf)) {
            collectedMp3 = [sniffBuf];
            sniffBuf = Buffer.alloc(0);
            continue;
          }
          const out = emitRaw(sniffBuf);
          sniffBuf = Buffer.alloc(0);
          if (out) {
            yieldedAny = true;
            yield { kind: 'pcm', data: out };
          }
          continue;
        }

        const out = emitRaw(buf);
        if (out) {
          yieldedAny = true;
          yield { kind: 'pcm', data: out };
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } else {
    const full = Buffer.from(await resp.arrayBuffer());
    if (full.length === 0) throw new Error('TTS returned empty audio buffer');
    if (!isExplicitRawPcm && !isRiffWavePrefix(full) && isMp3MagicPrefix(full)) {
      opts.onDetectedMp3?.();
      yield { kind: 'mp3', data: full, contentType: 'audio/mpeg' };
      return;
    }
    sniffed = true;
    const out = emitRaw(full);
    if (out) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }

  if (collectedMp3) {
    const mp3 = Buffer.concat(collectedMp3);
    if (mp3.length === 0) throw new Error('TTS returned empty audio buffer');
    opts.onDetectedMp3?.();
    yield { kind: 'mp3', data: mp3, contentType: 'audio/mpeg' };
    return;
  }

  if (!sniffed && sniffBuf.length > 0) {
    if (!isExplicitRawPcm && !isRiffWavePrefix(sniffBuf) && isMp3MagicPrefix(sniffBuf)) {
      opts.onDetectedMp3?.();
      yield { kind: 'mp3', data: sniffBuf, contentType: 'audio/mpeg' };
      return;
    }
    const out = emitRaw(sniffBuf);
    if (out) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }

  const tailIn = decoder.finish();
  if (!resampler && decoder.format) {
    resampler = new PcmResampler(decoder.format, VOICE_PCM_OUTPUT_SAMPLE_RATE);
  }
  if (resampler && tailIn.length > 0) {
    const out = resampler.push(tailIn);
    if (out.length > 0) {
      yieldedAny = true;
      yield { kind: 'pcm', data: out };
    }
  }
  if (resampler) {
    const flushed = resampler.flush();
    if (flushed.length > 0) {
      yieldedAny = true;
      yield { kind: 'pcm', data: flushed };
    }
  }

  if (!yieldedAny) {
    throw new Error('TTS returned empty audio buffer');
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
        if (dlBuf.length === 0) return { ok: false, error: 'TTS downloaded audio is empty' };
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
    if (buf.length === 0) {
      return { ok: false, error: 'TTS returned empty audio buffer' };
    }
    if (rawCt.includes('text/')) {
      return { ok: false, error: `TTS returned non-audio response (${rawCt}): ${buf.toString('utf8').slice(0, 160)}` };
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
  const resolved = await resolveTtsRequestParams(cfg, opts);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  const params = resolved.params;
  const formats = getPreferredStreamFormats(params);

  let resp: Response | null = null;
  let chosenFormat: TtsStreamFormat = formats[0]!;
  let lastError = 'TTS failed';
  const fallbackStatuses = params.isOpenRouterTts ? [400, 404, 415, 422] : [400, 415, 422];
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
          if (!params.isElevenLabs) providerStreamFormatCache.set(params.providerKey, 'mp3');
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
        if (!params.isElevenLabs) providerStreamFormatCache.set(params.providerKey, 'mp3');
      },
    });
    return;
  }

  yield* streamTtsResponseToChunks(resp, {
    signal: params.signal,
    fallbackSampleRate,
    onDetectedMp3: () => {
      if (!params.isElevenLabs && chosenFormat !== 'mp3') {
        providerStreamFormatCache.set(params.providerKey, 'mp3');
      }
    },
  });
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
  | { ok: false; configured: boolean; error: string }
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
  let lastError = 'TTS failed';
  let lastProviderLabel = '';
  for (const ttsEntry of candidates) {
    lastProviderLabel = ttsEntry.provider || ttsEntry.endpoint || '';
    const candidateCfg: VoiceFileConfig = {
      version: cfg.version,
      enabled: cfg.enabled,
      tts: ttsEntry,
      selection: cfg.selection,
    };
    const result = await synthesizeSpeechDirect(candidateCfg, { ...opts, dataDir });
    if (result.ok) {
      return {
        ok: true,
        buffer: result.buffer,
        contentType: result.contentType,
        voice: result.voice,
        model: result.model,
        isFallback: false,
      };
    }
    lastError = result.error;
    if (opts.signal?.aborted) break;
  }
  if (!opts.signal?.aborted) {
    opts.onError?.(lastError);
    if (process.env.VITEST !== 'true') {
      // eslint-disable-next-line no-console
      console.error('[rokbot-voice] TTS failed:', lastProviderLabel ? `(${lastProviderLabel}) ${lastError}` : lastError);
    }
  }
  return { ok: false, configured: true, error: lastError };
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

/* -------------------------------------------------------------------------- */
/*                                 speech.json                                */
/* -------------------------------------------------------------------------- */

export interface SpeechFileConfig {
  version?: number;
  enabled?: boolean;
  provider?: string;
  providerId?: string;
  oauthAccountId?: string;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  language?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fallbacks?: Array<Omit<SpeechFileConfig, 'fallbacks' | 'version'>>;
}

export function readSpeechConfig(dataDir: string): SpeechFileConfig | null {
  const resolver = getExternalAdminMediaResolver(dataDir);
  if (resolver) {
    const live = resolver.getSpeechConfig();
    if (live) return live;
  }
  return readJsonCached<SpeechFileConfig | null>(path.join(dataDir, 'speech.json'), null);
}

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
  'audio/flac': 'flac',
  'audio/aac': 'aac',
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
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
    dataDir?: string;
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

  const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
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

  let authToken = cfg.apiKey?.trim() || '';
  let chatgptAccountId: string | null = null;
  if (!authToken && cfg.oauthAccountId) {
    const resolver = opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined);
    if (!resolver) return { ok: false, error: 'OAuth token resolver unavailable' };
    try {
      const resolved = await resolver(cfg.oauthAccountId);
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

  const timeoutMs = typeof cfg.timeoutMs === 'number' && cfg.timeoutMs >= 1000 ? cfg.timeoutMs : 30_000;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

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
      const resp = await fetchWithTransientRetry(
        fetchFn,
        dgUrl.toString(),
        {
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
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const json = (await resp.json()) as {
        results?: {
          channels?: Array<{
            detected_language?: unknown;
            alternatives?: Array<{ transcript?: unknown }>;
          }>;
        };
      };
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
      const resp = await retryTransientAsync(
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
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const rawText = await resp.text();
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
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetOrUrl,
        {
          method: 'POST',
          headers: orHeaders,
          body: JSON.stringify(orBody),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const rawText = await resp.text();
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
      const resp = await retryTransientAsync(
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
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return {
          ok: false,
          status: resp.status,
          error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
        };
      }
      const json = (await resp.json()) as { text?: unknown; language_code?: unknown };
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
    const resp = await retryTransientAsync(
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
      { delaysMs: [350, 1000], signal },
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      return {
        ok: false,
        status: resp.status,
        error: detail ? `STT HTTP ${resp.status}: ${detail}` : `STT HTTP ${resp.status}`,
      };
    }
    const rawText = await resp.text();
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
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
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
  let lastError = 'STT failed';
  for (const candidateCfg of candidates) {
    const result = await transcribeAudioDirect(candidateCfg, { ...opts, dataDir });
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
  opts.onError?.(lastError);
  if (process.env.VITEST !== 'true') {
    // eslint-disable-next-line no-console
    console.error('[rokbot-voice] STT failed:', lastError);
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/*                                 media.json                                 */
/* -------------------------------------------------------------------------- */

export interface MediaProviderConfig {
  id: string;
  name?: string;
  adapter: string;
  baseUrl: string;
  enabled?: boolean;
  apiKey?: string;
  oauthAccountId?: string;
  headers?: Record<string, string>;
}

export interface MediaModelConfig {
  id: string;
  providerId: string;
  model: string;
  kind: string;
  enabled?: boolean;
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface MediaFileConfig {
  version?: number;
  providers?: MediaProviderConfig[];
  models?: MediaModelConfig[];
  defaults?: {
    image?: string;
    video?: string;
    watchVideo?: string;
    videoReview?: string;
  };
}

export function readMediaConfig(dataDir: string): MediaFileConfig | null {
  const fileFallback = readJsonCached<MediaFileConfig | null>(path.join(dataDir, 'media.json'), null);
  const resolver = getExternalAdminMediaResolver(dataDir);
  return resolver ? resolver.getMediaConfig(fileFallback) : fileFallback;
}

function isUnreachableLocalSidecarUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.hostname.toLowerCase() === 'host.docker.internal' && u.port === '18765';
  } catch {
    return true;
  }
}

export async function generateMediaImageDirect(opts: {
  provider: MediaProviderConfig;
  model: string;
  prompt: string;
  size?: string;
  parameters?: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  resolveOAuthToken?: ExternalOAuthResolver;
  dataDir?: string;
}): Promise<
  | { ok: true; buffer: Buffer; mimeType: string; model: string; providerId: string }
  | { ok: false; error: string; status?: number }
> {
  const { provider } = opts;
  const base = provider.baseUrl.replace(/\/+$/, '');
  if (!base) {
    return { ok: false, error: 'Image generation base URL is not configured' };
  }
  const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutSig = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

  let authToken = provider.apiKey?.trim() || '';
  let chatgptAccountId: string | null = null;
  const oauthResolver =
    !authToken && provider.oauthAccountId
      ? (opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined))
      : undefined;
  if (!authToken && provider.oauthAccountId) {
    if (!oauthResolver) {
      return { ok: false, error: 'OAuth token resolver unavailable' };
    }
    try {
      const resolved = await oauthResolver(provider.oauthAccountId);
      authToken = resolved.token;
      chatgptAccountId = resolved.chatgptAccountId ?? null;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'OAuth token resolution failed' };
    }
  }

  const effectiveImageAdapter =
    provider.adapter ||
    getMediaProviderDescriptor(detectMediaProviderKind(base, undefined, provider.id))?.imageGen?.adapter ||
    'openai-images';
  if (effectiveImageAdapter === 'openrouter-images') {
    const cleanOrBase = base.replace(/\/chat\/completions\/?$/i, '').replace(/\/images\/generations\/?$/i, '');
    const orHeaders = getMediaProviderDescriptor('openrouter')?.imageGen?.extraHeaders ?? {
      'HTTP-Referer': 'https://rokbot.dev',
      'X-Title': 'RokBot',
    };
    const aspectRatio =
      opts.size === '1024x1792' || opts.size === '9:16'
        ? '9:16'
        : opts.size === '1792x1024' || opts.size === '16:9'
          ? '16:9'
          : opts.size === '1:1' || opts.size === '1024x1024'
            ? '1:1'
            : undefined;
    try {
      const resp = await fetchWithTransientRetry(
        fetchFn,
        `${cleanOrBase}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...orHeaders,
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({
            ...(opts.parameters ?? {}),
            model: opts.model,
            messages: [{ role: 'user', content: opts.prompt }],
            modalities: ['image', 'text'],
            ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {}),
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return {
          ok: false,
          status: resp.status,
          error: detail ? `OpenRouter Image HTTP ${resp.status}: ${detail}` : `OpenRouter Image HTTP ${resp.status}`,
        };
      }
      const json = (await resp.json()) as {
        choices?: Array<{
          message?: {
            images?: Array<{ url?: string; image_url?: { url?: string } }>;
            content?: Array<{ type?: string; image_url?: { url?: string } }> | string;
          };
        }>;
      };
      const msg = json.choices?.[0]?.message;
      let imgUrl =
        msg?.images?.[0]?.image_url?.url?.trim() ||
        msg?.images?.[0]?.url?.trim() ||
        '';
      if (!imgUrl && Array.isArray(msg?.content)) {
        const imgPart = msg!.content.find((c) => c?.type === 'image_url' && c.image_url?.url);
        if (imgPart?.image_url?.url) imgUrl = imgPart.image_url.url.trim();
      }
      if (!imgUrl) {
        return { ok: false, error: 'OpenRouter chat completions response missing image payload' };
      }
      const dataMatch = /^data:(image\/[a-z0-9+.-]+);base64,(.+)$/i.exec(imgUrl);
      if (dataMatch) {
        const buffer = Buffer.from(dataMatch[2]!, 'base64');
        if (buffer.length > 0) {
          return {
            ok: true,
            buffer,
            mimeType: dataMatch[1]!.toLowerCase() || detectImageMime(buffer),
            model: opts.model,
            providerId: provider.id,
          };
        }
      }
      if (/^https?:\/\//i.test(imgUrl)) {
        const imgRes = await fetchWithTransientRetry(
          fetchFn,
          imgUrl,
          { method: 'GET', signal },
          { delaysMs: [350, 1000], signal, retryOn5xx: true },
        );
        if (!imgRes.ok) {
          return { ok: false, status: imgRes.status, error: `Failed to download OpenRouter image (HTTP ${imgRes.status})` };
        }
        const buffer = Buffer.from(await imgRes.arrayBuffer());
        if (buffer.length > 0) {
          const ct = (imgRes.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
          return {
            ok: true,
            buffer,
            mimeType: ct.startsWith('image/') ? ct : detectImageMime(buffer),
            model: opts.model,
            providerId: provider.id,
          };
        }
      }
      return { ok: false, error: 'Invalid OpenRouter image URL format' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (effectiveImageAdapter === 'chatgpt-codex-images') {
    if (!authToken) {
      return { ok: false, error: 'OAuth token missing for chatgpt-codex-images' };
    }
    const rawModel = (opts.model || '').trim() || 'gpt-image-1';
    const cleanModel = rawModel.replace(/^codex\//i, '').trim() || 'gpt-image-1';
    const isImageOnlyModel = classifyModelModality(cleanModel) === 'image';
    const paramDriver =
      (typeof opts.parameters?.responsesModel === 'string' && opts.parameters.responsesModel.trim()) ||
      (typeof opts.parameters?.driverModel === 'string' && opts.parameters.driverModel.trim()) ||
      '';
    const resolverDriver = !isImageOnlyModel
      ? ''
      : ((opts.dataDir ? getExternalAdminMediaResolver(opts.dataDir)?.getCodexDriverModel?.(provider.id) : null) || '');
    const primaryResponsesModel = !isImageOnlyModel ? cleanModel : (paramDriver || resolverDriver || 'gpt-5.4');
    const imageToolModel = isImageOnlyModel ? cleanModel : undefined;

    const buildCodexHeaders = (tok: string, acctId: string | null): Record<string, string> => {
      const out: Record<string, string> = {};
      if (provider.headers) {
        for (const [hk, hv] of Object.entries(provider.headers)) {
          const low = hk.toLowerCase();
          if (
            low === 'accept' ||
            low === 'authorization' ||
            low === 'content-type' ||
            low === 'session-id' ||
            low === 'session_id' ||
            low === 'x-client-request-id'
          ) {
            continue;
          }
          out[hk] = hv;
        }
      }
      out['Content-Type'] = 'application/json';
      Object.assign(
        out,
        buildCodexOAuthHeaders(tok, acctId, {
          stream: true,
          sessionId: randomUUID(),
          clientRequestId: randomUUID(),
        }),
      );
      return out;
    };

    const sendCodexImageRequest = async (responsesModel: string, includeToolModel: boolean) =>
      await fetchWithTransientRetry(
        fetchFn,
        `${base}/responses`,
        {
          method: 'POST',
          headers: buildCodexHeaders(authToken, chatgptAccountId),
          body: JSON.stringify({
            model: responsesModel,
            store: false,
            stream: true,
            instructions: 'Generate the requested image using the image_generation tool.',
            input: [{ role: 'user', content: opts.prompt }],
            tools: [
              {
                type: 'image_generation',
                ...(includeToolModel && imageToolModel ? { model: imageToolModel } : {}),
                ...(opts.size ? { size: opts.size } : {}),
              },
            ],
          }),
          signal,
        },
        { delaysMs: [350], signal },
      );

    try {
      let curResponsesModel = primaryResponsesModel;
      let includeToolModel = Boolean(imageToolModel);
      let resp = await sendCodexImageRequest(curResponsesModel, includeToolModel);

      if (resp.status === 401 && oauthResolver && provider.oauthAccountId && !signal.aborted) {
        await resp.body?.cancel?.().catch(() => {});
        try {
          const refreshed = await oauthResolver(provider.oauthAccountId, { forceRefresh: true });
          if (refreshed.token) {
            authToken = refreshed.token;
            chatgptAccountId = refreshed.chatgptAccountId ?? chatgptAccountId;
            resp = await sendCodexImageRequest(curResponsesModel, includeToolModel);
          }
        } catch {
          // keep original 401 response
        }
      }

      if (resp.status === 400 && !signal.aborted) {
        const detail400 = await readErrorSnippet(resp);
        if (includeToolModel && /model/i.test(detail400) && /tool|unknown|unrecognized|unsupported|extra_forbidden/i.test(detail400)) {
          includeToolModel = false;
          resp = await sendCodexImageRequest(curResponsesModel, false);
        } else if (
          isImageOnlyModel &&
          /model|invalid_model|not found|does not exist|unsupported/i.test(detail400)
        ) {
          const nextModel = curResponsesModel !== 'gpt-5.4' ? 'gpt-5.4' : cleanModel;
          if (nextModel && nextModel !== curResponsesModel) {
            curResponsesModel = nextModel;
            if (nextModel === cleanModel) includeToolModel = false;
            resp = await sendCodexImageRequest(curResponsesModel, includeToolModel);
          } else {
            return { ok: false, status: 400, error: detail400 ? `Image HTTP 400: ${detail400}` : 'Image HTTP 400' };
          }
        } else {
          return { ok: false, status: 400, error: detail400 ? `Image HTTP 400: ${detail400}` : 'Image HTTP 400' };
        }
      }

      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, status: resp.status, error: detail ? `Image HTTP ${resp.status}: ${detail}` : `Image HTTP ${resp.status}` };
      }

      const parsedSse = await readCodexImageSseStream(resp, signal);
      if (parsedSse.b64Result) {
        const buffer = Buffer.from(parsedSse.b64Result, 'base64');
        if (buffer.length > 0) {
          return { ok: true, buffer, mimeType: detectImageMime(buffer), model: opts.model, providerId: provider.id };
        }
      }
      if (parsedSse.sseError) {
        return { ok: false, error: `Codex image generation failed: ${parsedSse.sseError}` };
      }
      if (parsedSse.assistantText) {
        return { ok: false, error: `Codex responses stream returned no image payload: ${parsedSse.assistantText}` };
      }
      return { ok: false, error: 'Codex responses stream returned no image payload' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const endpoint = base.endsWith('/images/generations') ? base : `${base}/images/generations`;
  const bodyObj: Record<string, unknown> = {
    ...(opts.parameters ?? {}),
    model: opts.model,
    prompt: opts.prompt,
    n: 1,
    ...(opts.size ? { size: opts.size } : {}),
  };
  try {
    const resp = await fetchWithTransientRetry(
      fetchFn,
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          ...(provider.headers ?? {}),
        },
        body: JSON.stringify(bodyObj),
        signal,
      },
      { delaysMs: [350, 1000], signal },
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      return { ok: false, status: resp.status, error: detail ? `Image HTTP ${resp.status}: ${detail}` : `Image HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const first = Array.isArray(json?.data) ? json.data[0] : undefined;
    if (!first) {
      return { ok: false, error: 'Image API returned empty data array' };
    }

    if (typeof first.b64_json === 'string' && first.b64_json.trim()) {
      const buffer = Buffer.from(first.b64_json.trim(), 'base64');
      if (buffer.length > 0) {
        return { ok: true, buffer, mimeType: detectImageMime(buffer), model: opts.model, providerId: provider.id };
      }
    }
    if (typeof first.url === 'string' && first.url.trim()) {
      const imgRes = await fetchWithTransientRetry(
        fetchFn,
        first.url.trim(),
        { method: 'GET', signal },
        { delaysMs: [350, 1000], signal, retryOn5xx: true },
      );
      if (imgRes.ok) {
        const buffer = Buffer.from(await imgRes.arrayBuffer());
        if (buffer.length > 0) {
          const ct = (imgRes.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
          const mimeType = ct.startsWith('image/') ? ct : detectImageMime(buffer);
          return { ok: true, buffer, mimeType, model: opts.model, providerId: provider.id };
        }
      }
      return { ok: false, status: imgRes.status, error: `Failed to download image URL (HTTP ${imgRes.status})` };
    }
    return { ok: false, error: 'Image API response missing b64_json and url' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function generateMediaImageWithResult(
  dataDir: string,
  opts: {
    prompt: string;
    size?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<
  | { ok: true; buffer: Buffer; mimeType: string; model: string; providerId: string }
  | { ok: false; configured: boolean; error: string }
> {
  const cfg = readMediaConfig(dataDir);
  if (!cfg || !Array.isArray(cfg.providers) || !Array.isArray(cfg.models)) {
    return { ok: false, configured: false, error: 'No image generation model is configured in Voice & Media (/admin/#/media).' };
  }
  const supportedImageAdapters = getSupportedImageAdapters();
  const providersById = new Map<string, MediaProviderConfig>();
  for (const p of cfg.providers) {
    if (!p || typeof p.id !== 'string') continue;
    if (p.enabled === false) continue;
    if (!supportedImageAdapters.has(p.adapter)) continue;
    if (!p.baseUrl || isUnreachableLocalSidecarUrl(p.baseUrl)) continue;
    providersById.set(p.id, p);
  }
  if (providersById.size === 0) {
    return { ok: false, configured: false, error: 'No image generation model is configured in Voice & Media (/admin/#/media).' };
  }

  const eligibleModels = cfg.models.filter(
    (m) => m && m.enabled !== false && m.kind === 'image' && providersById.has(m.providerId),
  );
  if (eligibleModels.length === 0) {
    return { ok: false, configured: false, error: 'No image generation model is configured in Voice & Media (/admin/#/media).' };
  }

  const defaultId = cfg.defaults?.image?.trim();
  const ordered = defaultId
    ? [
        ...eligibleModels.filter((m) => m.id === defaultId),
        ...eligibleModels.filter((m) => m.id !== defaultId),
      ]
    : eligibleModels;

  const totalBudgetMs = opts.timeoutMs ?? 100_000;
  const deadlineMs = Date.now() + totalBudgetMs;
  let lastError = 'Image generation failed';
  for (let i = 0; i < ordered.length; i++) {
    const model = ordered[i]!;
    const provider = providersById.get(model.providerId);
    if (!provider) continue;
    if (opts.signal?.aborted) break;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 1000) break;
    const remainingCandidates = ordered.length - i;
    const attemptTimeoutMs =
      remainingCandidates <= 1
        ? Math.min(90_000, remainingMs)
        : Math.min(75_000, Math.max(25_000, Math.floor(remainingMs * 0.7)));
    const res = await generateMediaImageDirect({
      provider,
      model: model.model,
      prompt: opts.prompt,
      size: opts.size,
      parameters: model.parameters,
      timeoutMs: attemptTimeoutMs,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
      resolveOAuthToken: opts.resolveOAuthToken,
      dataDir,
    });
    if (res.ok) {
      return { ok: true, buffer: res.buffer, mimeType: res.mimeType, model: res.model, providerId: res.providerId };
    }
    lastError = res.error;
  }
  return { ok: false, configured: true, error: lastError };
}

async function readCodexImageSseStream(
  resp: Response,
  signal: AbortSignal,
): Promise<{ b64Result: string; sseError?: string; assistantText?: string }> {
  let b64Result = '';
  let sseError = '';
  let assistantText = '';
  let shouldStop = false;

  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      shouldStop = true;
      return;
    }
    try {
      const ev = JSON.parse(dataStr) as {
        type?: string;
        result?: string;
        b64_json?: string;
        delta?: string;
        message?: string;
        error?: { message?: string };
        item?: { type?: string; result?: string; b64_json?: string; status?: string; error?: { message?: string } };
        response?: {
          status?: string;
          error?: { message?: string };
          output?: Array<{ type?: string; result?: string; b64_json?: string; status?: string; error?: { message?: string } }>;
        };
      };
      if (ev.item?.type === 'image_generation_call') {
        const itemB64 = typeof ev.item.result === 'string' && ev.item.result.trim()
          ? ev.item.result.trim()
          : typeof ev.item.b64_json === 'string' && ev.item.b64_json.trim()
            ? ev.item.b64_json.trim()
            : '';
        if (itemB64) b64Result = itemB64;
        if (ev.item.status === 'failed' && ev.item.error?.message) {
          sseError = ev.item.error.message;
        }
      }
      if (ev.type?.includes('image_generation_call') && !ev.type.includes('partial_image')) {
        const evB64 = typeof ev.result === 'string' && ev.result.trim()
          ? ev.result.trim()
          : typeof ev.b64_json === 'string' && ev.b64_json.trim()
            ? ev.b64_json.trim()
            : '';
        if (evB64) b64Result = evB64;
      }
      if (Array.isArray(ev.response?.output)) {
        for (const out of ev.response.output) {
          if (out?.type === 'image_generation_call') {
            const outB64 = typeof out.result === 'string' && out.result.trim()
              ? out.result.trim()
              : typeof out.b64_json === 'string' && out.b64_json.trim()
                ? out.b64_json.trim()
                : '';
            if (outB64) b64Result = outB64;
            if (out.status === 'failed' && out.error?.message) {
              sseError = out.error.message;
            }
          }
        }
      }
      if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string' && assistantText.length < 300) {
        assistantText += ev.delta;
      }
      if (ev.type === 'error') {
        sseError = ev.error?.message || ev.message || sseError || 'Codex stream error';
        shouldStop = true;
      } else if (ev.type === 'response.failed' || ev.response?.status === 'failed') {
        sseError = ev.response?.error?.message || ev.error?.message || sseError || 'Codex response failed';
        shouldStop = true;
      } else if (ev.type === 'response.completed' || ev.type === 'response.done') {
        shouldStop = true;
      }
    } catch {
      // ignore non-JSON SSE lines
    }
  };

  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const sseText = await resp.text();
    for (const line of sseText.split(/\r?\n/)) {
      handleLine(line);
      if (shouldStop) break;
    }
    return {
      b64Result,
      ...(sseError ? { sseError } : {}),
      ...(assistantText.trim() ? { assistantText: assistantText.trim().slice(0, 300) } : {}),
    };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (!shouldStop && !signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          handleLine(line);
          if (shouldStop) break;
          nlIdx = buffer.indexOf('\n');
        }
      }
    }
    buffer += decoder.decode();
    if (!shouldStop && buffer) {
      for (const line of buffer.split(/\r?\n/)) {
        handleLine(line);
        if (shouldStop) break;
      }
    }
  } finally {
    if (shouldStop) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return {
    b64Result,
    ...(sseError ? { sseError } : {}),
    ...(assistantText.trim() ? { assistantText: assistantText.trim().slice(0, 300) } : {}),
  };
}

export async function generateMediaImage(
  dataDir: string,
  opts: {
    prompt: string;
    size?: string;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<{ buffer: Buffer; mimeType: string; model: string; providerId: string } | null> {
  const res = await generateMediaImageWithResult(dataDir, opts);
  if (!res.ok) return null;
  return { buffer: res.buffer, mimeType: res.mimeType, model: res.model, providerId: res.providerId };
}

function detectImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return 'image/png';
}

export async function generateMediaVideoDirect(opts: {
  provider: MediaProviderConfig;
  model: string;
  prompt: string;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  generateAudio?: boolean;
  waitForCompletion?: boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  resolveOAuthToken?: ExternalOAuthResolver;
  dataDir?: string;
}): Promise<
  | {
      ok: true;
      jobId?: string;
      status: string;
      videoUrl?: string;
      pollingUrl?: string;
      model: string;
      providerId: string;
    }
  | { ok: false; error: string; status?: number }
> {
  const { provider } = opts;
  const base = provider.baseUrl.replace(/\/+$/, '');
  if (!base) {
    return { ok: false, error: 'Video generation base URL is not configured' };
  }
  if (!opts.prompt?.trim()) {
    return { ok: false, error: 'Video prompt is empty' };
  }
  const fetchFn: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;

  let authToken = provider.apiKey?.trim() || '';
  if (!authToken && provider.oauthAccountId) {
    const resolver = opts.resolveOAuthToken ?? (opts.dataDir ? getExternalOAuthResolver(opts.dataDir) : undefined);
    if (!resolver) return { ok: false, error: 'OAuth token resolver unavailable' };
    try {
      const resolved = await resolver(provider.oauthAccountId);
      authToken = resolved.token;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'OAuth token resolution failed' };
    }
  }

  const effectiveVideoAdapter =
    provider.adapter ||
    getMediaProviderDescriptor(detectMediaProviderKind(base, undefined, provider.id))?.videoGen?.adapter ||
    'openai-videos';
  const isOpenRouter = effectiveVideoAdapter === 'openrouter-videos';
  const extraVidHeaders = isOpenRouter
    ? (getMediaProviderDescriptor('openrouter')?.videoGen?.extraHeaders ?? {
        'HTTP-Referer': 'https://rokbot.dev',
        'X-Title': 'RokBot',
      })
    : {};
  const endpoint = /\/videos$/i.test(base) ? base : `${base}/videos`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    ...extraVidHeaders,
    ...(provider.headers ?? {}),
  };

  const payload: Record<string, unknown> = {
    model: opts.model,
    prompt: opts.prompt.trim(),
    ...(opts.duration && opts.duration > 0 ? { duration: opts.duration } : {}),
    ...(opts.resolution ? { resolution: opts.resolution } : {}),
    ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
    ...(typeof opts.generateAudio === 'boolean' ? { generate_audio: opts.generateAudio } : {}),
  };

  const extractVideoUrl = (j: Record<string, unknown>): string | undefined => {
    const unsigned = Array.isArray(j.unsigned_urls) ? j.unsigned_urls : [];
    const urls = Array.isArray(j.urls) ? j.urls : [];
    const data = Array.isArray(j.data) ? (j.data as Array<{ url?: unknown }>) : [];
    const cand =
      (typeof unsigned[0] === 'string' && unsigned[0].trim()) ||
      (typeof urls[0] === 'string' && urls[0].trim()) ||
      (typeof j.output_url === 'string' && j.output_url.trim()) ||
      (typeof j.video_url === 'string' && j.video_url.trim()) ||
      (typeof j.url === 'string' && j.url.trim()) ||
      (typeof data[0]?.url === 'string' && data[0].url.trim()) ||
      '';
    return cand || undefined;
  };

  try {
    const resp = await fetchWithTransientRetry(
      fetchFn,
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      },
      { delaysMs: [350], signal },
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      return {
        ok: false,
        status: resp.status,
        error: detail ? `Video HTTP ${resp.status}: ${detail}` : `Video HTTP ${resp.status}`,
      };
    }
    const initial = (await resp.json()) as Record<string, unknown>;
    const jobId = typeof initial.id === 'string' && initial.id.trim() ? initial.id.trim() : undefined;
    let status = typeof initial.status === 'string' ? initial.status.trim().toLowerCase() : 'completed';
    const pollingUrl =
      (typeof initial.polling_url === 'string' && initial.polling_url.trim()) ||
      (jobId ? `${endpoint}/${encodeURIComponent(jobId)}` : undefined);
    let videoUrl = extractVideoUrl(initial);

    if (videoUrl || status === 'completed' || status === 'succeeded') {
      return {
        ok: true,
        ...(jobId ? { jobId } : {}),
        status: 'completed',
        ...(videoUrl ? { videoUrl } : {}),
        ...(pollingUrl ? { pollingUrl } : {}),
        model: opts.model,
        providerId: provider.id,
      };
    }

    if (status === 'failed' || status === 'error') {
      return {
        ok: false,
        error: String(initial.error ?? 'Video generation job failed'),
      };
    }

    if (opts.waitForCompletion === false || !pollingUrl) {
      return {
        ok: true,
        ...(jobId ? { jobId } : {}),
        status: status || 'processing',
        ...(pollingUrl ? { pollingUrl } : {}),
        model: opts.model,
        providerId: provider.id,
      };
    }

    const pollIntervalMs = Math.max(100, opts.pollIntervalMs ?? 2000);
    while (Date.now() < deadline && !signal.aborted) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      if (signal.aborted) break;
      const pollResp = await fetchWithTransientRetry(
        fetchFn,
        pollingUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            ...extraVidHeaders,
            ...(provider.headers ?? {}),
          },
          signal,
        },
        { delaysMs: [350, 1000], signal, retryOn5xx: true },
      );
      if (!pollResp.ok) {
        const detail = await readErrorSnippet(pollResp);
        return {
          ok: false,
          status: pollResp.status,
          error: detail ? `Video poll HTTP ${pollResp.status}: ${detail}` : `Video poll HTTP ${pollResp.status}`,
        };
      }
      const pj = (await pollResp.json()) as Record<string, unknown>;
      status = typeof pj.status === 'string' ? pj.status.trim().toLowerCase() : status;
      videoUrl = extractVideoUrl(pj);
      if (videoUrl || status === 'completed' || status === 'succeeded') {
        return {
          ok: true,
          ...(jobId ? { jobId } : {}),
          status: 'completed',
          ...(videoUrl ? { videoUrl } : {}),
          ...(pollingUrl ? { pollingUrl } : {}),
          model: opts.model,
          providerId: provider.id,
        };
      }
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        return {
          ok: false,
          error: String(pj.error ?? `Video generation ${status}`),
        };
      }
    }

    return {
      ok: true,
      ...(jobId ? { jobId } : {}),
      status: status || 'processing',
      ...(pollingUrl ? { pollingUrl } : {}),
      model: opts.model,
      providerId: provider.id,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function generateMediaVideoWithResult(
  dataDir: string,
  opts: {
    prompt: string;
    duration?: number;
    resolution?: string;
    aspectRatio?: string;
    generateAudio?: boolean;
    waitForCompletion?: boolean;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<
  | {
      ok: true;
      jobId?: string;
      status: string;
      videoUrl?: string;
      pollingUrl?: string;
      model: string;
      providerId: string;
    }
  | { ok: false; configured: boolean; error: string }
> {
  const cfg = readMediaConfig(dataDir);
  if (!cfg || !Array.isArray(cfg.providers) || !Array.isArray(cfg.models)) {
    return { ok: false, configured: false, error: 'No video generation model is configured in Voice & Media (/admin/#/media).' };
  }
  const providersById = new Map<string, MediaProviderConfig>();
  for (const p of cfg.providers) {
    if (!p || typeof p.id !== 'string' || p.enabled === false) continue;
    if (!p.baseUrl || isUnreachableLocalSidecarUrl(p.baseUrl)) continue;
    providersById.set(p.id, p);
  }
  const eligibleModels = cfg.models.filter(
    (m) => m && m.enabled !== false && m.kind === 'video' && providersById.has(m.providerId),
  );
  if (eligibleModels.length === 0) {
    return { ok: false, configured: false, error: 'No video generation model is configured in Voice & Media (/admin/#/media).' };
  }
  const defaultId = cfg.defaults?.video?.trim();
  const ordered = defaultId
    ? [...eligibleModels.filter((m) => m.id === defaultId), ...eligibleModels.filter((m) => m.id !== defaultId)]
    : eligibleModels;
  let lastError = 'Video generation failed';
  for (const model of ordered) {
    const provider = providersById.get(model.providerId);
    if (!provider) continue;
    const res = await generateMediaVideoDirect({
      provider,
      model: model.model,
      prompt: opts.prompt,
      duration: opts.duration,
      resolution: opts.resolution,
      aspectRatio: opts.aspectRatio,
      generateAudio: opts.generateAudio,
      waitForCompletion: opts.waitForCompletion,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
      resolveOAuthToken: opts.resolveOAuthToken,
      dataDir,
    });
    if (res.ok) return res;
    lastError = res.error;
  }
  return { ok: false, configured: true, error: lastError };
}

export async function generateMediaVideo(
  dataDir: string,
  opts: {
    prompt: string;
    duration?: number;
    resolution?: string;
    aspectRatio?: string;
    generateAudio?: boolean;
    waitForCompletion?: boolean;
    signal?: AbortSignal;
    fetchImpl?: FetchLike;
    resolveOAuthToken?: ExternalOAuthResolver;
  },
): Promise<{
  ok: true;
  jobId?: string;
  status: string;
  videoUrl?: string;
  pollingUrl?: string;
  model: string;
  providerId: string;
} | null> {
  const res = await generateMediaVideoWithResult(dataDir, opts);
  return res.ok ? res : null;
}

/* -------------------------------------------------------------------------- */
/*                              web-services.json                             */
/* -------------------------------------------------------------------------- */

export interface WebProviderConfig {
  id: string;
  name?: string;
  adapter: string;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  model?: string;
  headers?: Record<string, string>;
}

export interface WebServicesFileConfig {
  version?: number;
  providers?: WebProviderConfig[];
  defaults?: {
    search?: string;
    searchFallbacks?: string[];
    fetch?: string;
  };
  models?: Array<{ model: string; search?: string; fetch?: string }>;
}

export function readWebServicesConfig(dataDir: string): WebServicesFileConfig | null {
  const fileFallback = readJsonCached<WebServicesFileConfig | null>(path.join(dataDir, 'web-services.json'), null);
  const resolver = getExternalAdminMediaResolver(dataDir);
  return resolver ? resolver.getWebServicesConfig(fileFallback) : fileFallback;
}

function resolveWebProvider(
  cfg: WebServicesFileConfig | null,
  kind: 'search' | 'fetch',
): WebProviderConfig | null {
  if (!cfg || !Array.isArray(cfg.providers)) return null;
  const enabled = cfg.providers.filter((p) => p && p.enabled !== false && p.baseUrl);
  const preferredId = cfg.defaults?.[kind]?.trim();
  if (preferredId) {
    const found = enabled.find((p) => p.id === preferredId);
    if (found) return found;
  }
  if (kind === 'fetch') {
    return enabled.find((p) => p.adapter !== 'responses-search') ?? null;
  }
  return enabled[0] ?? null;
}

export async function runWebSearchDirect(
  provider: WebProviderConfig,
  query: string,
  maxResults = 8,
  fetchImpl?: FetchLike,
): Promise<{
  ok: boolean;
  answer?: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  error?: string;
}> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { ok: false, results: [], error: 'query is required' };
  }
  const fetchFn: FetchLike = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const adapter = (provider.adapter || '').trim().toLowerCase();
  const base = (provider.baseUrl || '').replace(/\/+$/, '');
  const signal = AbortSignal.timeout(45_000);

  try {
    if (adapter === 'tavily') {
      const targetUrl = base ? `${base.replace(/\/search$/i, '')}/search` : 'https://api.tavily.com/search';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(provider.headers ?? {}) },
          body: JSON.stringify({
            api_key: provider.apiKey?.trim() || '',
            query: cleanQuery,
            max_results: maxResults,
            include_answer: true,
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Tavily HTTP ${resp.status}: ${detail}` : `Tavily HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        answer?: string;
        results?: Array<{ title?: string; url?: string; content?: string }>;
      };
      return {
        ok: true,
        ...(typeof json.answer === 'string' && json.answer.trim() ? { answer: json.answer.trim() } : {}),
        results: (Array.isArray(json.results) ? json.results : []).slice(0, maxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.content ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'brave') {
      const u = new URL(base || 'https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', cleanQuery);
      u.searchParams.set('count', String(maxResults));
      const resp = await fetchWithTransientRetry(
        fetchFn,
        u.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(provider.apiKey?.trim() ? { 'X-Subscription-Token': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Brave HTTP ${resp.status}: ${detail}` : `Brave HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
      };
      return {
        ok: true,
        results: (json.web?.results ?? []).slice(0, maxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.description ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'serper') {
      const targetUrl = base || 'https://google.serper.dev/search';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { 'X-API-KEY': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({ q: cleanQuery, num: maxResults }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Serper HTTP ${resp.status}: ${detail}` : `Serper HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        answerBox?: { answer?: string; snippet?: string };
        organic?: Array<{ title?: string; link?: string; snippet?: string }>;
      };
      const answer = json.answerBox?.answer || json.answerBox?.snippet;
      return {
        ok: true,
        ...(answer ? { answer } : {}),
        results: (json.organic ?? []).slice(0, maxResults).map((item) => ({
          title: String(item.title ?? item.link ?? ''),
          url: String(item.link ?? ''),
          snippet: String(item.snippet ?? '').slice(0, 2000),
        })),
      };
    }

    if (adapter === 'duckduckgo') {
      const u = new URL('https://api.duckduckgo.com/');
      u.searchParams.set('q', cleanQuery);
      u.searchParams.set('format', 'json');
      u.searchParams.set('no_html', '1');
      const resp = await fetchWithTransientRetry(
        fetchFn,
        u.toString(),
        { method: 'GET', signal },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        return { ok: false, results: [], error: `DuckDuckGo HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        AbstractText?: string;
        AbstractURL?: string;
        Heading?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string; Topics?: Array<{ Text?: string; FirstURL?: string }> }>;
      };
      const results: Array<{ title: string; url: string; snippet: string }> = [];
      if (json.AbstractURL && json.AbstractText) {
        results.push({ title: json.Heading || json.AbstractURL, url: json.AbstractURL, snippet: json.AbstractText });
      }
      for (const topic of json.RelatedTopics ?? []) {
        if (results.length >= maxResults) break;
        if (topic.FirstURL && topic.Text) {
          results.push({ title: topic.Text.split(' - ')[0] || topic.FirstURL, url: topic.FirstURL, snippet: topic.Text });
        } else if (Array.isArray(topic.Topics)) {
          for (const sub of topic.Topics) {
            if (results.length >= maxResults) break;
            if (sub.FirstURL && sub.Text) {
              results.push({ title: sub.Text.split(' - ')[0] || sub.FirstURL, url: sub.FirstURL, snippet: sub.Text });
            }
          }
        }
      }
      return {
        ok: true,
        ...(json.AbstractText ? { answer: json.AbstractText } : {}),
        results: results.slice(0, maxResults),
      };
    }

    if (adapter === 'exa') {
      const targetUrl = base ? `${base.replace(/\/search$/i, '')}/search` : 'https://api.exa.ai/search';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        targetUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({
            query: cleanQuery,
            numResults: maxResults,
            contents: { text: { maxCharacters: 1500 } },
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Exa HTTP ${resp.status}: ${detail}` : `Exa HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        results?: Array<{ title?: string; url?: string; text?: string; summary?: string; snippet?: string }>;
      };
      return {
        ok: true,
        results: (Array.isArray(json.results) ? json.results : []).slice(0, maxResults).map((item) => ({
          title: String(item.title ?? item.url ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.text ?? item.summary ?? item.snippet ?? '').slice(0, 2000),
        })),
      };
    }

    if (!base) {
      return { ok: false, results: [], error: `Base URL is required for web search provider "${adapter || 'unknown'}"` };
    }

    if (adapter === 'responses-search') {
      const resp = await fetchWithTransientRetry(
        fetchFn,
        `${base}/responses`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({
            model: provider.model || 'gpt-4o-mini',
            tools: [{ type: 'web_search' }],
            tool_choice: 'required',
            store: false,
            input: `Search the web for the following query. Return a concise factual answer with source citations.\n${cleanQuery}`,
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
      }
      const data = (await resp.json()) as {
        output?: Array<{
          type?: string;
          content?: Array<{
            type?: string;
            text?: string;
            annotations?: Array<{ type?: string; url?: string; title?: string }>;
          }>;
        }>;
      };
      const output = Array.isArray(data.output) ? data.output : [];
      const contentItems = output.flatMap((o) => (o.type === 'message' && Array.isArray(o.content) ? o.content : []));
      const answer = contentItems
        .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
        .map((c) => c.text!)
        .join('\n')
        .trim();
      const citations = contentItems
        .flatMap((c) => (Array.isArray(c.annotations) ? c.annotations : []))
        .filter((a) => a.type === 'url_citation' && typeof a.url === 'string');
      const results = citations.slice(0, maxResults).map((c) => ({
        title: String(c.title || c.url),
        url: String(c.url),
        snippet: '',
      }));
      return { ok: true, ...(answer ? { answer } : {}), results };
    }

    if (adapter === 'anthropic-tools') {
      const resp = await fetchWithTransientRetry(
        fetchFn,
        `${base}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(provider.apiKey?.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({
            model: provider.model || 'claude-sonnet-4-20250514',
            max_tokens: 4096,
            tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
            tool_choice: { type: 'auto' },
            messages: [{ role: 'user', content: `Use web_search to search and summarize: ${cleanQuery}` }],
          }),
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (!resp.ok) {
        const detail = await readErrorSnippet(resp);
        return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
      }
      const json = (await resp.json()) as {
        content?: Array<{ type?: string; text?: string; content?: Array<{ title?: string; url?: string }> }>;
      };
      const items = Array.isArray(json.content) ? json.content : [];
      const answer = items.filter((i) => i.type === 'text' && i.text).map((i) => i.text!).join('\n').trim();
      const refs = items
        .filter((i) => i.type === 'web_search_tool_result' && Array.isArray(i.content))
        .flatMap((i) => i.content!);
      return {
        ok: true,
        ...(answer ? { answer } : {}),
        results: refs.slice(0, maxResults).map((r) => ({
          title: String(r.title || r.url || ''),
          url: String(r.url || ''),
          snippet: '',
        })),
      };
    }

    const endpointPath = adapter === 'deepseek-tools' ? '/v1/tools/search' : '/search';
    const resp = await fetchWithTransientRetry(
      fetchFn,
      `${base}${endpointPath}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
          ...(provider.headers ?? {}),
        },
        body: JSON.stringify({ query: cleanQuery, count: maxResults, need_content: true }),
        signal,
      },
      { delaysMs: [350, 1000], signal },
    );
    if (!resp.ok) {
      const detail = await readErrorSnippet(resp);
      return { ok: false, results: [], error: detail ? `Web search HTTP ${resp.status}: ${detail}` : `Web search HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as {
      answer?: string;
      results?: Array<{ title?: string; url?: string; text?: string; content?: string; snippet?: string; summary?: string }>;
      documents?: Array<{ title?: string; url?: string; text?: string; content?: string; snippet?: string; summary?: string }>;
    };
    const rawList = Array.isArray(json.results) ? json.results : Array.isArray(json.documents) ? json.documents : [];
    return {
      ok: true,
      ...(typeof json.answer === 'string' && json.answer.trim() ? { answer: json.answer.trim() } : {}),
      results: rawList.slice(0, maxResults).map((item) => ({
        title: String(item.title ?? item.url ?? ''),
        url: String(item.url ?? ''),
        snippet: String(item.snippet ?? item.summary ?? item.text ?? item.content ?? '').slice(0, 2000),
      })),
    };
  } catch (err) {
    return { ok: false, results: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runWebSearch(
  dataDir: string,
  query: string,
  maxResults = 8,
  fetchImpl?: FetchLike,
): Promise<{
  ok: boolean;
  answer?: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  error?: string;
}> {
  const cfg = readWebServicesConfig(dataDir);
  const primary = resolveWebProvider(cfg, 'search');
  if (!primary) {
    return { ok: false, results: [], error: 'Web search is not configured in web-services.json' };
  }
  const ordered: WebProviderConfig[] = [primary];
  const seen = new Set<string>([primary.id]);
  const fallbackIds = Array.isArray(cfg?.defaults?.searchFallbacks) ? cfg!.defaults!.searchFallbacks! : [];
  if (fallbackIds.length > 0 && Array.isArray(cfg?.providers)) {
    for (const fid of fallbackIds) {
      if (!fid || seen.has(fid)) continue;
      const found = cfg.providers.find((p) => p && p.id === fid && p.enabled !== false && p.baseUrl);
      if (found) {
        seen.add(found.id);
        ordered.push(found);
      }
    }
  }
  let lastRes: {
    ok: boolean;
    answer?: string;
    results: Array<{ title: string; url: string; snippet: string }>;
    error?: string;
  } = { ok: false, results: [], error: 'Web search failed' };
  for (const prov of ordered) {
    const res = await runWebSearchDirect(prov, query, maxResults, fetchImpl);
    if (res.ok) return res;
    lastRes = res;
  }
  return lastRes;
}

// A second DNS lookup in fetch() would allow rebinding after validation. Keep the
// original URL for Host and TLS, and use only this hop's checked answers on retries.
function pinnedWebGet(addresses: dns.LookupAddress[]): FetchLike {
  return async (url, init) => {
    const transport = url.startsWith('https:') ? https : http;
    const requestHeaders: http.OutgoingHttpHeaders = { 'Accept-Encoding': 'gzip, deflate' };
    new Headers(init.headers).forEach((value, key) => {
      requestHeaders[key] = value;
    });
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      transport.get(
        url,
        {
          agent: false,
          signal: init.signal ?? undefined,
          headers: requestHeaders,
          lookup: (_host, options, cb) => {
            if (options.all) cb(null, addresses);
            else cb(null, addresses[0]!.address, addresses[0]!.family);
          },
        },
        resolve,
      ).on('error', reject);
    });
    const status = res.statusCode ?? 502;
    const headers = new Headers();
    if (res.headers.location) headers.set('location', res.headers.location);
    if (res.headers['content-type']) headers.set('content-type', res.headers['content-type']);
    if (status >= 300 || status === 204 || status === 205) {
      res.destroy();
      return new Response(null, { status, headers });
    }
    const encoding = res.headers['content-encoding']?.toLowerCase();
    const body = Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>;
    return new Response(
      encoding === 'gzip' || encoding === 'deflate' ? body.pipeThrough(new DecompressionStream(encoding)) : body,
      { status, headers },
    );
  };
}

async function assertSafePublicUrl(rawUrl: string, fetchImpl?: FetchLike): Promise<{ url: URL; get: FetchLike }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    host.endsWith('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata' ||
    host.startsWith('metadata.')
  ) {
    throw new Error(`Blocked private or local hostname: ${host}`);
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4 && isBlockedIpv4(host)) {
    throw new Error(`Blocked private IPv4 address: ${host}`);
  }
  if (ipVer === 6 && isBlockedIpv6(host)) {
    throw new Error(`Blocked private IPv6 address: ${host}`);
  }
  // A custom transport owns resolution (e.g. offline fixtures). Always pin native requests.
  if (ipVer === 0 && (!fetchImpl || fetchImpl === globalThis.fetch)) {
    const addrs = await dns.promises.lookup(parsed.hostname, { all: true });
    if (!addrs.length) throw new Error(`Unable to resolve host: ${host}`);
    const blocked = addrs.find(isBlockedWebDnsAddress);
    if (blocked) throw new Error(`Blocked resolved private IPv${blocked.family} address for ${host}`);
    return { url: parsed, get: pinnedWebGet(addrs) };
  }
  return { url: parsed, get: fetchImpl ?? globalThis.fetch };
}

function htmlToCleanText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() : '';
  const stripped = html
    .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: stripped };
}

export async function runWebFetch(
  dataDir: string,
  rawUrl: string,
  maxChars = 20_000,
  fetchImpl?: FetchLike,
): Promise<{ ok: boolean; url: string; title?: string; content: string; truncated?: boolean; error?: string }> {
  let target: { url: URL; get: FetchLike };
  try {
    target = await assertSafePublicUrl(rawUrl, fetchImpl);
  } catch (err) {
    return { ok: false, url: rawUrl, content: '', error: err instanceof Error ? err.message : String(err) };
  }

  const targetUrl = target.url;
  const fetchFn: FetchLike = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const cfg = readWebServicesConfig(dataDir);
  const provider = resolveWebProvider(cfg, 'fetch');
  const signal = AbortSignal.timeout(30_000);

  if (provider && (provider.adapter === 'deepseek-tools' || provider.adapter === 'http-json')) {
    try {
      const base = provider.baseUrl.replace(/\/+$/, '');
      const endpointPath = provider.adapter === 'deepseek-tools' ? '/v1/tools/fetch' : '/fetch';
      const resp = await fetchWithTransientRetry(
        fetchFn,
        `${base}${endpointPath}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey?.trim() ? { Authorization: `Bearer ${provider.apiKey.trim()}` } : {}),
          },
          body: JSON.stringify({ url: targetUrl.toString() }),
          signal,
        },
        { delaysMs: [350], signal },
      );
      if (resp.ok) {
        const json = (await resp.json()) as { content?: string; title?: string };
        if (typeof json.content === 'string') {
          const truncated = json.content.length > maxChars;
          return {
            ok: true,
            url: targetUrl.toString(),
            title: typeof json.title === 'string' ? json.title : undefined,
            content: json.content.slice(0, maxChars),
            truncated,
          };
        }
      }
    } catch {
      // fall back to direct fetch
    }
  }

  try {
    let current = target;
    let resp: Response | null = null;
    for (let hops = 0; hops < 4; hops++) {
      resp = await fetchWithTransientRetry(
        current.get,
        current.url.toString(),
        {
          method: 'GET',
          headers: {
            'User-Agent': 'RokBot-Host/1.0',
            Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
          },
          redirect: 'manual',
          signal,
        },
        { delaysMs: [350, 1000], signal },
      );
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        current = await assertSafePublicUrl(new URL(loc, current.url).toString(), fetchImpl);
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) {
      return { ok: false, url: current.url.toString(), content: '', error: `HTTP ${resp?.status ?? 0}` };
    }
    const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
    const raw = (await resp.text()).slice(0, 1024 * 1024);
    const { title, text } = ct.includes('html') ? htmlToCleanText(raw) : { title: '', text: raw.trim() };
    const truncated = text.length > maxChars;
    return {
      ok: true,
      url: current.url.toString(),
      ...(title ? { title } : {}),
      content: text.slice(0, maxChars),
      truncated,
    };
  } catch (err) {
    return { ok: false, url: targetUrl.toString(), content: '', error: err instanceof Error ? err.message : String(err) };
  }
}
