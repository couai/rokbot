import fs from 'node:fs';
import path from 'node:path';
import { getSupportedImageAdapters } from '../media-provider-registry.js';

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
export const getExternalOAuthResolver = oauthResolvers.get;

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
export const getExternalAdminMediaResolver = adminMediaResolvers.get;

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

export function clearCachedConfigFiles(): void {
  configCache.clear();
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

export function isUnreachableLocalSidecarUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.hostname.toLowerCase() === 'host.docker.internal' && u.port === '18765';
  } catch {
    return true;
  }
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

export function resolveWebProvider(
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

/* -------------------------------------------------------------------------- */
/*                          Configured capabilities                           */
/* -------------------------------------------------------------------------- */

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
