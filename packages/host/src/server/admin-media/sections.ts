import { MEDIA_SECTION_KEYS, type MediaSectionKey } from '../media-provider-registry.js';

export interface MediaConnectionEntry {
  id: string;
  label?: string;
  enabled?: boolean;
  providerId?: string;
  providerName?: string;
  provider?: string;
  baseUrl?: string;
  endpoint?: string;
  url?: string;
  apiKey?: string;
  hasApiKey?: boolean;
  clearApiKey?: boolean;
  oauthAccountId?: string;
  model?: string;
  voice?: string;
  referenceId?: string;
  speed?: number;
  language?: string;
  size?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
  generateAudio?: boolean;
  maxResults?: number;
  latency?: string;
  timeoutMs?: number;
  [key: string]: unknown;
}

const SECTION_SHARED_META_KEYS = new Set(['connections', 'voiceCandidates']);

export const DEFAULT_MEDIA_CONFIG: Record<MediaSectionKey, Record<string, unknown>> = {
  realtimeVoice: {
    enabled: true,
    provider: 'openai',
    url: '',
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    model: 'gpt-4o-realtime-preview',
    voice: 'alloy',
  },
  stt: {
    enabled: true,
    provider: 'host-native',
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    model: 'whisper-1',
    language: 'auto',
  },
  tts: {
    enabled: true,
    provider: 'host-native',
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    model: 'tts-1',
    voice: 'alloy',
    speed: 1.0,
  },
  imageGen: {
    enabled: true,
    provider: 'demo',
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    model: 'gpt-image-1',
    size: '1024x1024',
  },
  videoGen: {
    enabled: false,
    provider: 'openrouter',
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    model: 'bytedance/seedance-2.6-flash',
    resolution: '720p',
    aspectRatio: '16:9',
    duration: 5,
    generateAudio: true,
  },
  webSearch: {
    enabled: true,
    provider: 'duckduckgo',
    baseUrl: '',
    endpoint: '',
    apiKey: '',
    maxResults: 5,
  },
};

export function stripSectionMeta(sec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sec)) {
    if (SECTION_SHARED_META_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function extractConnectionEntry(
  rawConn: Record<string, unknown>,
  fallbackId: string,
  defaults: Record<string, unknown>,
): MediaConnectionEntry {
  const base = stripSectionMeta(defaults);
  const rawId = typeof rawConn.id === 'string' && rawConn.id.trim() ? rawConn.id.trim() : fallbackId;
  const cleaned = stripSectionMeta(rawConn);
  return {
    ...base,
    ...cleaned,
    id: rawId,
    enabled: cleaned.enabled !== false,
  };
}

export function mirrorPrimaryToSection(
  kind: MediaSectionKey,
  sectionEnabled: boolean,
  connections: MediaConnectionEntry[],
  voiceCandidates?: unknown,
): Record<string, unknown> {
  const primary = connections[0];
  const base: Record<string, unknown> = { ...DEFAULT_MEDIA_CONFIG[kind] };
  if (primary) {
    for (const [k, v] of Object.entries(primary)) {
      if (k === 'id' || k === 'label' || k === 'enabled') continue;
      base[k] = v;
    }
    // Preserve clearApiKey/hasApiKey absence cleanly
    if (primary.providerId === undefined) delete base.providerId;
    if (primary.providerName === undefined) delete base.providerName;
    if (primary.oauthAccountId === undefined) delete base.oauthAccountId;
    if (primary.apiKey === undefined) delete base.apiKey;
  }
  base.enabled = sectionEnabled;
  base.connections = connections;
  if (kind === 'tts' && Array.isArray(voiceCandidates)) {
    base.voiceCandidates = voiceCandidates;
  }
  return base;
}

export function normalizeMediaConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of MEDIA_SECTION_KEYS) {
    const incoming = raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key])
      ? (raw[key] as Record<string, unknown>)
      : {};
    const flatMerged: Record<string, unknown> = { ...DEFAULT_MEDIA_CONFIG[key], ...stripSectionMeta(incoming) };
    const sectionEnabled = typeof incoming.enabled === 'boolean'
      ? incoming.enabled
      : Boolean(DEFAULT_MEDIA_CONFIG[key].enabled);
    const rawConns = Array.isArray(incoming.connections)
      ? incoming.connections.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
      : [];
    const connections: MediaConnectionEntry[] =
      rawConns.length > 0
        ? rawConns.map((c, idx) =>
            extractConnectionEntry(c, `${key}-${idx + 1}`, DEFAULT_MEDIA_CONFIG[key]),
          )
        : [extractConnectionEntry({ ...flatMerged, enabled: true }, `${key}-1`, DEFAULT_MEDIA_CONFIG[key])];
    // Guarantee unique IDs inside a section
    const seenIds = new Set<string>();
    for (let i = 0; i < connections.length; i++) {
      let id = connections[i]!.id;
      if (!id || seenIds.has(id)) {
        id = `${key}-${i + 1}`;
        let suffix = 2;
        while (seenIds.has(id)) {
          id = `${key}-${i + 1}-${suffix++}`;
        }
        connections[i] = { ...connections[i]!, id };
      }
      seenIds.add(id);
    }
    out[key] = mirrorPrimaryToSection(
      key,
      sectionEnabled,
      connections,
      key === 'tts' ? incoming.voiceCandidates : undefined,
    );
  }
  if (typeof raw.updatedAtMs === 'number') {
    out.updatedAtMs = raw.updatedAtMs;
  }
  return out;
}

export function mergeMediaSection(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...stripSectionMeta(existing) };
  for (const [k, v] of Object.entries(incoming)) {
    if (k === 'apiKey' || k === 'hasApiKey' || k === 'clearApiKey' || k === 'connections') continue;
    next[k] = v;
  }
  if (incoming.clearApiKey === true) {
    next.apiKey = '';
  } else if (typeof incoming.apiKey === 'string') {
    const trimmed = incoming.apiKey.trim();
    if (trimmed && trimmed !== '••••••••') {
      next.apiKey = trimmed;
    }
  }
  return next;
}

function redactSingleEntry(raw: Record<string, unknown>): Record<string, unknown> {
  const rawKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'apiKey' || k === 'clearApiKey' || k === 'connections') continue;
    copy[k] = v;
  }
  copy.hasApiKey = rawKey.length > 0;
  return copy;
}

export function redactMediaConfig(stored: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of MEDIA_SECTION_KEYS) {
    const secRaw = stored[key] && typeof stored[key] === 'object' && !Array.isArray(stored[key])
      ? (stored[key] as Record<string, unknown>)
      : {};
    const copy = redactSingleEntry(secRaw);
    if (Array.isArray(secRaw.connections)) {
      copy.connections = secRaw.connections
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
        .map((c) => redactSingleEntry(c));
    }
    out[key] = copy;
  }
  if (typeof stored.updatedAtMs === 'number') {
    out.updatedAtMs = stored.updatedAtMs;
  }
  return out;
}

export function normalizeCustomHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function getResolvedConnections(
  sec: Record<string, unknown>,
): MediaConnectionEntry[] {
  if (Array.isArray(sec.connections) && sec.connections.length > 0) {
    return sec.connections.filter(
      (c): c is MediaConnectionEntry => Boolean(c && typeof c === 'object' && !Array.isArray(c)),
    );
  }
  return [{ ...stripSectionMeta(sec), id: 'default-1', enabled: sec.enabled !== false }];
}
