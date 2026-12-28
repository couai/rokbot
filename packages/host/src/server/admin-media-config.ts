import type { ModelProvider } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { resolveActiveProviderCredentials } from '../kernel/router.js';
import type {
  ExternalAdminMediaResolver,
  MediaFileConfig,
  MediaModelConfig,
  MediaProviderConfig,
  SpeechFileConfig,
  VoiceCandidateConfig,
  VoiceFileConfig,
  WebProviderConfig,
  WebServicesFileConfig,
} from './external-services.js';

import {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getMediaProviderDescriptor,
  getOriginOrCleanBase,
  getWebSearchProviderDescriptor,
  MEDIA_SECTION_EXTRA_ENDPOINT_KEY,
  MEDIA_SECTION_KEYS,
  normalizeWebSearchBaseUrl,
  resolveImageProviderEntry,
  resolveMediaProviderId,
  resolveVideoProviderEntry,
  SUPPORTED_WEB_SEARCH_ADAPTERS,
  type MediaSectionKey,
} from './media-provider-registry.js';

export {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getOriginOrCleanBase,
  MEDIA_SECTION_KEYS,
  SUPPORTED_WEB_SEARCH_ADAPTERS,
  type MediaSectionKey,
};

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

function stripSectionMeta(sec: Record<string, unknown>): Record<string, unknown> {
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

function mirrorPrimaryToSection(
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

function normalizeCustomHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveOAuthAccountIdForProvider(db: HostDatabase, prov: ModelProvider): string {
  if (prov.authType !== 'oauth') return '';
  const direct = typeof prov.oauthAccountId === 'string' ? prov.oauthAccountId.trim() : '';
  if (direct) return direct;
  try {
    const row = db.db
      .prepare(
        `SELECT id FROM model_oauth_accounts
         WHERE provider_id = ? AND status IN ('connected', 'expiring')
         ORDER BY is_active DESC, updated_at_ms DESC LIMIT 1`,
      )
      .get(prov.id) as { id?: string } | undefined;
    return typeof row?.id === 'string' ? row.id.trim() : '';
  } catch {
    return '';
  }
}

function isStaleUnkeyedAdminDefaultProvider(p: MediaProviderConfig | undefined): boolean {
  if (!p) return false;
  return (
    p.id === 'admin-image-default' &&
    p.baseUrl.replace(/\/+$/, '').toLowerCase() === 'https://api.openai.com/v1' &&
    !p.apiKey?.trim() &&
    !p.oauthAccountId?.trim()
  );
}

function pickCodexDriverModelFromDb(db: HostDatabase, providerId?: string): string | null {
  try {
    const synced = db.getJsonScope<
      Record<string, { models?: Array<{ id?: string; modality?: string; hidden?: boolean }> }>
    >('model_catalog_synced_v2', {});
    const cfg = db.getModelConfigRow().config;
    const targetProv =
      (providerId ? cfg.providers.find((p) => p.id === providerId) : undefined) ??
      cfg.providers.find(
        (p) =>
          p.oauthProviderId === 'openai-codex' ||
          p.baseUrl.toLowerCase().includes('chatgpt.com/backend-api/codex'),
      );
    const pid = targetProv?.id || providerId || 'prov-oauth-openai-codex';
    const entries = Array.isArray(synced[pid]?.models) ? synced[pid]!.models! : [];
    const chatIds = entries
      .filter((m) => m && !m.hidden && (!m.modality || m.modality === 'chat') && typeof m.id === 'string' && m.id.trim())
      .map((m) => m.id!.trim());
    if (chatIds.includes('gpt-5.4')) return 'gpt-5.4';
    const nonMini = chatIds.find((id) => !/(?:mini|nano)$/i.test(id));
    if (nonMini) return nonMini;
    if (chatIds[0]) return chatIds[0];
    const prof = cfg.profiles.find((pr) => pr.providerId === pid && pr.model?.trim());
    return prof?.model?.trim() || null;
  } catch {
    return null;
  }
}

function resolveSingleConnectionFromModelProvider(
  db: HostDatabase,
  kind: MediaSectionKey,
  existingSec: Record<string, unknown>,
  incomingSec: Record<string, unknown>,
): Record<string, unknown> {
  const merged = mergeMediaSection(existingSec, incomingSec);

  const hasProviderIdProp = Object.prototype.hasOwnProperty.call(incomingSec, 'providerId');
  const prevProvId = typeof existingSec.providerId === 'string' ? existingSec.providerId.trim() : '';
  const rawProvId = hasProviderIdProp
    ? (typeof incomingSec.providerId === 'string' ? incomingSec.providerId.trim() : '')
    : prevProvId;
  const providerChanged = hasProviderIdProp && rawProvId !== prevProvId;

  if (hasProviderIdProp && !rawProvId) {
    delete merged.providerId;
    delete merged.providerName;
    delete merged.oauthAccountId;
    delete merged.headers;
    if (incomingSec.clearApiKey === true || (providerChanged && !incomingSec.apiKey)) {
      merged.apiKey = '';
    }
    return merged;
  }

  if (!rawProvId) return merged;
  const prov = db.getModelConfigRow().config.providers.find((p) => p.id === rawProvId);
  if (!prov) {
    merged.oauthAccountId = '';
    if (providerChanged && !incomingSec.apiKey) {
      merged.apiKey = '';
    }
    return merged;
  }

  const cleanBase = prov.baseUrl.replace(/\/+$/, '');
  const extraEpKey = MEDIA_SECTION_EXTRA_ENDPOINT_KEY[kind];
  const explicitProvEndpoint =
    prov.extraEndpoints && typeof prov.extraEndpoints[extraEpKey] === 'string'
      ? prov.extraEndpoints[extraEpKey]!.trim()
      : '';
  const normIncomingBase = typeof incomingSec.baseUrl === 'string' ? incomingSec.baseUrl.trim().replace(/\/+$/, '') : '';
  const normExistingBase = String(existingSec.baseUrl || '').trim().replace(/\/+$/, '');
  const normIncomingEp = typeof incomingSec.endpoint === 'string' ? incomingSec.endpoint.trim().replace(/\/+$/, '') : '';
  const normExistingEp = String(existingSec.endpoint || '').trim().replace(/\/+$/, '');
  const explicitBaseOverride =
    !providerChanged &&
    normIncomingBase !== '' &&
    normIncomingBase !== normExistingBase;
  const incomingEpIsBareBase =
    normIncomingEp !== '' &&
    (normIncomingEp === cleanBase || normIncomingEp === normExistingBase || normIncomingEp === normIncomingBase);
  const explicitEpOverride =
    !providerChanged &&
    normIncomingEp !== '' &&
    normIncomingEp !== normExistingEp &&
    !incomingEpIsBareBase;

  merged.providerId = prov.id;
  merged.providerName = prov.name;

  if (kind === 'webSearch') {
    const curWsProv = typeof merged.provider === 'string' ? merged.provider.trim().toLowerCase() : '';
    if (!curWsProv || curWsProv === 'duckduckgo') {
      merged.provider = cleanBase.toLowerCase().includes('deepseek.com') ? 'deepseek-tools' : 'responses-search';
    }
    if (providerChanged || !explicitBaseOverride) {
      merged.baseUrl = cleanBase;
    }
    if (providerChanged || !explicitEpOverride) {
      merged.endpoint = explicitProvEndpoint || cleanBase;
      if (explicitProvEndpoint) {
        merged.baseUrl = explicitProvEndpoint;
      }
    }
  } else {
    const detectedKind = detectMediaProviderKind(cleanBase, prov.oauthProviderId, prov.id);
    const incomingExplicitProv =
      typeof incomingSec.provider === 'string' && incomingSec.provider.trim()
        ? incomingSec.provider.trim().toLowerCase()
        : '';
    const existingExplicitProv =
      typeof existingSec.provider === 'string' && existingSec.provider.trim()
        ? existingSec.provider.trim().toLowerCase()
        : '';
    const isBuiltinFallback = (p: string) => p === '' || p === 'host-native' || p === 'demo';
    const providerKind =
      !providerChanged && incomingExplicitProv && !isBuiltinFallback(incomingExplicitProv)
        ? resolveMediaProviderId(incomingExplicitProv, cleanBase, prov.oauthProviderId, prov.id)
        : !providerChanged && !isBuiltinFallback(existingExplicitProv)
          ? resolveMediaProviderId(existingExplicitProv, cleanBase, prov.oauthProviderId, prov.id)
          : detectedKind;
    const provDesc = getMediaProviderDescriptor(providerKind);
    const derived = deriveMediaEndpointForProvider(kind, providerKind, cleanBase);
    merged.provider = providerKind;
    if (providerChanged || !explicitBaseOverride) {
      const baseFromExtra = explicitProvEndpoint
        ? deriveMediaEndpointForProvider(kind, providerKind, explicitProvEndpoint).baseUrl
        : '';
      merged.baseUrl = baseFromExtra || derived.baseUrl;
      if (derived.url) merged.url = derived.url;
      else if (kind !== 'realtimeVoice') delete merged.url;
    }
    if (providerChanged || !explicitEpOverride) {
      merged.endpoint = explicitProvEndpoint || derived.endpoint;
      if (kind === 'realtimeVoice' && explicitProvEndpoint) {
        merged.url = explicitProvEndpoint;
        merged.baseUrl = explicitProvEndpoint;
      }
    } else if (kind === 'tts' || kind === 'stt') {
      const normalizedCustomEp = deriveMediaEndpointForProvider(kind, providerKind, normIncomingEp).endpoint;
      if (normalizedCustomEp) {
        merged.endpoint = normalizedCustomEp;
      }
    }
    if (kind === 'tts' && provDesc?.tts?.clearRedundantVoice && typeof merged.voice === 'string' && merged.voice.trim()) {
      merged.referenceId = merged.voice.trim();
    }
    if (kind === 'tts' && providerChanged && provDesc?.tts?.defaultVoice === '') {
      const incVoice = typeof incomingSec.voice === 'string' ? incomingSec.voice.trim().toLowerCase() : '';
      const incRef = typeof incomingSec.referenceId === 'string' ? incomingSec.referenceId.trim().toLowerCase() : '';
      const isPlaceholderVoice = (v: string) => v === '' || v === 'alloy' || v === 'default';
      if (isPlaceholderVoice(incVoice) && isPlaceholderVoice(incRef)) {
        merged.voice = '';
        delete merged.referenceId;
      }
    }
  }

  const provHeaders = normalizeCustomHeaders(prov.headers);
  if (provHeaders) merged.headers = provHeaders;
  else delete merged.headers;

  const resolvedOAuthAcctId = resolveOAuthAccountIdForProvider(db, prov);
  if (prov.authType === 'oauth' && resolvedOAuthAcctId) {
    merged.oauthAccountId = resolvedOAuthAcctId;
    delete merged.apiKey;
  } else {
    merged.oauthAccountId = '';
    const activeKey = resolveActiveProviderCredentials(prov).apiKey ?? '';
    if (!incomingSec.apiKey) {
      merged.apiKey = activeKey;
    }
  }
  return merged;
}

export function resolveMediaSectionFromModelProvider(
  db: HostDatabase,
  kind: MediaSectionKey,
  existingSec: Record<string, unknown>,
  incomingSec: Record<string, unknown>,
): Record<string, unknown> {
  const existingConns = Array.isArray(existingSec.connections)
    ? existingSec.connections.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
    : [];
  const existingById = new Map<string, Record<string, unknown>>();
  for (const c of existingConns) {
    if (typeof c.id === 'string' && c.id.trim()) {
      existingById.set(c.id.trim(), c);
    }
  }

  const nextSectionEnabled =
    typeof incomingSec.enabled === 'boolean'
      ? incomingSec.enabled
      : typeof existingSec.enabled === 'boolean'
        ? existingSec.enabled
        : Boolean(DEFAULT_MEDIA_CONFIG[kind].enabled);
  const nextVoiceCandidates =
    kind === 'tts'
      ? (Array.isArray(incomingSec.voiceCandidates) ? incomingSec.voiceCandidates : existingSec.voiceCandidates)
      : undefined;

  // Case 1: explicit non-empty connections array
  const hasExplicitConnections = Array.isArray(incomingSec.connections) && incomingSec.connections.length > 0;
  if (hasExplicitConnections) {
    const incomingConns = (incomingSec.connections as unknown[]).filter(
      (c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)),
    );
    const seenIds = new Set<string>();
    const resolvedConns: MediaConnectionEntry[] = [];
    for (let i = 0; i < incomingConns.length; i++) {
      const inc = incomingConns[i]!;
      let cid = typeof inc.id === 'string' && inc.id.trim() ? inc.id.trim() : `${kind}-${i + 1}`;
      if (seenIds.has(cid)) {
        let suffix = 2;
        while (seenIds.has(`${cid}-${suffix}`)) suffix++;
        cid = `${cid}-${suffix}`;
      }
      seenIds.add(cid);
      const prev = existingById.get(cid) ?? (i === 0 ? stripSectionMeta(existingSec) : {});
      const resolved = resolveSingleConnectionFromModelProvider(db, kind, prev, inc);
      resolvedConns.push({
        ...resolved,
        id: cid,
        ...(typeof inc.label === 'string' ? { label: inc.label.trim() } : typeof prev.label === 'string' ? { label: prev.label } : {}),
        enabled: typeof inc.enabled === 'boolean' ? inc.enabled : typeof prev.enabled === 'boolean' ? prev.enabled : true,
      });
    }
    return mirrorPrimaryToSection(kind, nextSectionEnabled, resolvedConns, nextVoiceCandidates);
  }

  // Case 2 & Case 3: legacy flat patch OR empty live re-resolution {}
  const isLiveRefresh = Object.keys(incomingSec).length === 0;
  if (isLiveRefresh && existingConns.length > 0) {
    const resolvedConns: MediaConnectionEntry[] = existingConns.map((c, idx) => {
      const cid = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `${kind}-${idx + 1}`;
      const resolved = resolveSingleConnectionFromModelProvider(db, kind, c, {});
      return {
        ...resolved,
        id: cid,
        ...(typeof c.label === 'string' ? { label: c.label } : {}),
        enabled: c.enabled !== false,
      };
    });
    return mirrorPrimaryToSection(kind, nextSectionEnabled, resolvedConns, nextVoiceCandidates);
  }

  // Legacy flat patch without connections[]: update primary (index 0) and preserve connections[1..n]
  const prevPrimary = existingConns[0] ?? stripSectionMeta(existingSec);
  const primaryId =
    typeof prevPrimary.id === 'string' && prevPrimary.id.trim()
      ? prevPrimary.id.trim()
      : `${kind}-1`;
  const resolvedPrimary = resolveSingleConnectionFromModelProvider(db, kind, prevPrimary, incomingSec);
  const primaryEntry: MediaConnectionEntry = {
    ...resolvedPrimary,
    id: primaryId,
    ...(typeof prevPrimary.label === 'string' ? { label: prevPrimary.label } : {}),
    enabled:
      incomingSec.enabled === true
        ? true
        : typeof prevPrimary.enabled === 'boolean'
          ? prevPrimary.enabled
          : true,
  };
  const tailConns: MediaConnectionEntry[] = existingConns.slice(1).map((c, idx) => {
    const cid = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `${kind}-${idx + 2}`;
    const resolved = resolveSingleConnectionFromModelProvider(db, kind, c, {});
    return {
      ...resolved,
      id: cid,
      ...(typeof c.label === 'string' ? { label: c.label } : {}),
      enabled: c.enabled !== false,
    };
  });
  return mirrorPrimaryToSection(kind, nextSectionEnabled, [primaryEntry, ...tailConns], nextVoiceCandidates);
}

export function resolveConnectionForTest(
  db: HostDatabase,
  kind: MediaSectionKey,
  stored: Record<string, unknown>,
  connectionId: string | undefined,
  overrideSec: Record<string, unknown>,
): Record<string, unknown> {
  const sec = (stored[kind] ?? {}) as Record<string, unknown>;
  const cid = typeof connectionId === 'string' ? connectionId.trim() : '';
  if (cid && Array.isArray(sec.connections)) {
    const found = sec.connections.find(
      (c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && (c as Record<string, unknown>).id === cid),
    );
    if (found) {
      return resolveSingleConnectionFromModelProvider(db, kind, found, overrideSec);
    }
  }
  return resolveSingleConnectionFromModelProvider(db, kind, stripSectionMeta(sec), overrideSec);
}

export function resolveAllAdminMediaSectionsLive(db: HostDatabase): Record<string, unknown> {
  const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const cur = normalizeMediaConfig(raw);
  const next: Record<string, unknown> = { ...cur };
  for (const key of MEDIA_SECTION_KEYS) {
    next[key] = resolveMediaSectionFromModelProvider(
      db,
      key,
      (cur[key] ?? {}) as Record<string, unknown>,
      {},
    );
  }
  return next;
}

export function promoteMediaConnectionToUnifiedProvider(
  db: HostDatabase,
  kind: MediaSectionKey,
  connectionId?: string,
  overrideName?: string,
): { ok: true; providerId: string; providerName: string; mediaConfig: Record<string, unknown> } {
  const curRaw = db.getJsonScope<Record<string, unknown>>('media_config', {});
  const cur = normalizeMediaConfig(curRaw);
  const sec = (cur[kind] ?? {}) as Record<string, unknown>;
  const conns = getResolvedConnections(sec);
  const idx = connectionId
    ? conns.findIndex((c) => c.id === connectionId)
    : 0;
  const targetIdx = idx >= 0 ? idx : 0;
  const conn = conns[targetIdx] ?? conns[0]!;
  const rawEndpoint = (typeof conn.endpoint === 'string' && conn.endpoint.trim()) || '';
  const rawBase = (typeof conn.baseUrl === 'string' && conn.baseUrl.trim()) || rawEndpoint;
  if (!rawBase) {
    throw new Error('Standalone connection has no baseUrl or endpoint to promote');
  }

  let baseOrigin = rawBase.replace(/\/+$/, '');
  try {
    const parsed = new URL(rawBase);
    baseOrigin = parsed.pathname && parsed.pathname !== '/'
      ? rawBase.replace(/\/(tts|asr|audio\/speech|audio\/transcriptions|images\/generations|chat\/completions|videos|text-to-speech|speech-to-text|listen|v1\/tools\/search|search)\/?$/i, '').replace(/\/+$/, '') || parsed.origin
      : parsed.origin;
  } catch {
    // keep rawBase
  }
  const extraEpKey = MEDIA_SECTION_EXTRA_ENDPOINT_KEY[kind];
  const apiKey = typeof conn.apiKey === 'string' ? conn.apiKey.trim() : '';
  const provHeaders = normalizeCustomHeaders(conn.headers);
  const detectedName =
    (overrideName && overrideName.trim()) ||
    (typeof conn.label === 'string' && conn.label.trim()) ||
    (typeof conn.providerName === 'string' && conn.providerName.trim()) ||
    (() => {
      try {
        return new URL(baseOrigin).hostname;
      } catch {
        return `Custom ${kind}`;
      }
    })();

  let boundProviderId = '';
  let boundProviderName = detectedName;

  db.mutateModelConfig((cfg) => {
    const normBase = baseOrigin.toLowerCase();
    const existing = cfg.providers.find((p) => {
      const pBase = p.baseUrl.replace(/\/+$/, '').toLowerCase();
      if (pBase !== normBase) return false;
      const pKey = resolveActiveProviderCredentials(p).apiKey ?? '';
      return !apiKey || !pKey || apiKey === pKey;
    });

    if (existing) {
      boundProviderId = existing.id;
      boundProviderName = existing.name;
      const nextExtra = rawEndpoint
        ? { ...(existing.extraEndpoints ?? {}), [extraEpKey]: rawEndpoint }
        : existing.extraEndpoints;
      const nextProv: ModelProvider = {
        ...existing,
        ...(apiKey && !resolveActiveProviderCredentials(existing).apiKey ? { apiKey } : {}),
        ...(nextExtra ? { extraEndpoints: nextExtra } : {}),
        ...(provHeaders ? { headers: { ...(existing.headers ?? {}), ...provHeaders } } : {}),
      };
      return {
        config: {
          ...cfg,
          providers: cfg.providers.map((p) => (p.id === existing.id ? nextProv : p)),
        },
      };
    }

    const existingIds = new Set(cfg.providers.map((p) => p.id));
    let newId = `prov-${kind}-${Date.now().toString(36)}`;
    let suffix = 2;
    while (existingIds.has(newId)) newId = `prov-${kind}-${Date.now().toString(36)}-${suffix++}`;
    boundProviderId = newId;
    const newProv: ModelProvider = {
      id: newId,
      name: detectedName,
      apiFormat: 'openai',
      baseUrl: baseOrigin,
      ...(apiKey ? { apiKey } : {}),
      ...(rawEndpoint ? { extraEndpoints: { [extraEpKey]: rawEndpoint } } : {}),
      ...(provHeaders ? { headers: provHeaders } : {}),
      enabled: true,
    };
    return {
      config: {
        ...cfg,
        providers: [...cfg.providers, newProv],
      },
    };
  });

  const updatedConns = conns.map((c, i) =>
    i === targetIdx
      ? {
          ...c,
          providerId: boundProviderId,
          providerName: boundProviderName,
          ...(rawEndpoint ? { endpoint: rawEndpoint } : {}),
        }
      : c,
  );
  const nextSec = resolveMediaSectionFromModelProvider(db, kind, sec, {
    ...sec,
    connections: updatedConns,
  });
  const nextMedia = { ...cur, [kind]: nextSec, updatedAtMs: Date.now() };
  db.setJsonScope('media_config', nextMedia);
  return { ok: true, providerId: boundProviderId, providerName: boundProviderName, mediaConfig: nextMedia };
}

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

function getResolvedConnections(
  sec: Record<string, unknown>,
): MediaConnectionEntry[] {
  if (Array.isArray(sec.connections) && sec.connections.length > 0) {
    return sec.connections.filter(
      (c): c is MediaConnectionEntry => Boolean(c && typeof c === 'object' && !Array.isArray(c)),
    );
  }
  return [{ ...stripSectionMeta(sec), id: 'default-1', enabled: sec.enabled !== false }];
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

export function buildExternalAdminMediaResolver(db: HostDatabase): ExternalAdminMediaResolver {
  return {
    getSpeechConfig(): SpeechFileConfig | null {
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
    },

    getVoiceConfig(): VoiceFileConfig | null {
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
    },

    getCodexDriverModel(providerId?: string): string | null {
      return pickCodexDriverModelFromDb(db, providerId);
    },

    getMediaConfig(fileFallback: MediaFileConfig | null): MediaFileConfig | null {
      const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
      const hasImg = Boolean(raw?.imageGen && typeof raw.imageGen === 'object' && !Array.isArray(raw.imageGen));
      const hasVid = Boolean(raw?.videoGen && typeof raw.videoGen === 'object' && !Array.isArray(raw.videoGen));
      if (!hasImg && !hasVid) return fileFallback;

      const cur = normalizeMediaConfig(raw);
      const rawProviders: MediaProviderConfig[] = Array.isArray(fileFallback?.providers)
        ? [...fileFallback!.providers!]
        : [];
      const staleDefaultProvIds = new Set(
        rawProviders.filter((p) => isStaleUnkeyedAdminDefaultProvider(p)).map((p) => p.id),
      );
      let providers: MediaProviderConfig[] = rawProviders.filter((p) => !staleDefaultProvIds.has(p?.id));
      let models: MediaModelConfig[] = (Array.isArray(fileFallback?.models) ? fileFallback!.models! : []).filter(
        (m) => m && !(staleDefaultProvIds.has(m.providerId) && m.id.startsWith('admin-img:admin-image-default:')),
      );
      const defaults: NonNullable<MediaFileConfig['defaults']> = { ...(fileFallback?.defaults ?? {}) };
      if (defaults.image && defaults.image.startsWith('admin-img:admin-image-default:') && !models.some((m) => m?.id === defaults.image)) {
        delete defaults.image;
      }
      let changed = staleDefaultProvIds.size > 0;

      if (hasImg) {
        const imgSec = resolveMediaSectionFromModelProvider(
          db,
          'imageGen',
          (cur.imageGen ?? {}) as Record<string, unknown>,
          {},
        );
        const imgConns = getResolvedConnections(imgSec);
        const addedImgModels: MediaModelConfig[] = [];
        const addedImgModelIds = new Set<string>();
        const sectionEnabled = imgSec.enabled !== false;

        for (let i = 0; i < imgConns.length; i++) {
          const img = imgConns[i]!;
          if (img.enabled === false) continue;
          const imgModel = typeof img.model === 'string' ? img.model.trim() : '';
          const resolvedImg = resolveImageProviderEntry(img);
          const oauthAcctId = typeof img.oauthAccountId === 'string' ? img.oauthAccountId.trim() : '';
          const apiKey = typeof img.apiKey === 'string' ? img.apiKey.trim() : '';
          if (resolvedImg.providerKind === 'demo' || !imgModel || (!resolvedImg.baseUrl && !oauthAcctId)) continue;

          const baseProvId = resolvedImg.providerId;
          const connKey = img.id || `img-${i + 1}`;
          const mediaProvId = i === 0 && imgConns.length === 1 ? baseProvId : `${baseProvId}:${connKey}`;
          const mediaModelId =
            i === 0 && imgConns.length === 1
              ? `admin-img:${baseProvId}:${imgModel}`
              : `admin-img:${connKey}:${imgModel}`;
          const imgHeaders = normalizeCustomHeaders(img.headers);
          const provEntry: MediaProviderConfig = {
            id: mediaProvId,
            name: typeof img.providerName === 'string' ? img.providerName : String(img.provider || resolvedImg.providerKind || 'OpenAI'),
            adapter: resolvedImg.adapter,
            baseUrl: resolvedImg.baseUrl || 'https://chatgpt.com/backend-api/codex',
            enabled: sectionEnabled,
            ...(oauthAcctId ? { oauthAccountId: oauthAcctId } : {}),
            ...(apiKey && !oauthAcctId ? { apiKey } : {}),
            ...(imgHeaders ? { headers: imgHeaders } : {}),
          };
          providers = [...providers.filter((p) => p?.id !== mediaProvId), provEntry];
          const modelEntry: MediaModelConfig = {
            id: mediaModelId,
            providerId: mediaProvId,
            model: imgModel,
            kind: 'image',
            enabled: sectionEnabled,
            name: imgModel,
          };
          addedImgModels.push(modelEntry);
          addedImgModelIds.add(mediaModelId);
        }

        if (addedImgModels.length > 0) {
          models = [...addedImgModels, ...models.filter((m) => m && !addedImgModelIds.has(m.id))];
          defaults.image = addedImgModels[0]!.id;
          changed = true;
        }
      }

      if (hasVid) {
        const vidSec = resolveMediaSectionFromModelProvider(
          db,
          'videoGen',
          (cur.videoGen ?? {}) as Record<string, unknown>,
          {},
        );
        const vidConns = getResolvedConnections(vidSec);
        const addedVidModels: MediaModelConfig[] = [];
        const addedVidModelIds = new Set<string>();
        const sectionEnabled = vidSec.enabled !== false;

        for (let i = 0; i < vidConns.length; i++) {
          const vid = vidConns[i]!;
          if (vid.enabled === false) continue;
          const vidModel = typeof vid.model === 'string' ? vid.model.trim() : '';
          const resolvedVid = resolveVideoProviderEntry(vid);
          const apiKey = typeof vid.apiKey === 'string' ? vid.apiKey.trim() : '';
          if (!vidModel || !resolvedVid.baseUrl) continue;

          const baseProvId = resolvedVid.providerId;
          const connKey = vid.id || `vid-${i + 1}`;
          const vidProvKey = i === 0 && vidConns.length === 1 ? `${baseProvId}:video` : `${baseProvId}:video:${connKey}`;
          const mediaModelId =
            i === 0 && vidConns.length === 1
              ? `admin-vid:${baseProvId}:${vidModel}`
              : `admin-vid:${connKey}:${vidModel}`;
          const vidHeaders = normalizeCustomHeaders(vid.headers);
          const provEntry: MediaProviderConfig = {
            id: vidProvKey,
            name: typeof vid.providerName === 'string' ? vid.providerName : String(vid.provider || resolvedVid.providerKind || 'OpenRouter'),
            adapter: resolvedVid.adapter,
            baseUrl: resolvedVid.baseUrl,
            enabled: sectionEnabled,
            ...(apiKey ? { apiKey } : {}),
            ...(vidHeaders ? { headers: vidHeaders } : {}),
          };
          providers = [...providers.filter((p) => p?.id !== vidProvKey), provEntry];
          const modelEntry: MediaModelConfig = {
            id: mediaModelId,
            providerId: vidProvKey,
            model: vidModel,
            kind: 'video',
            enabled: sectionEnabled,
            name: vidModel,
          };
          addedVidModels.push(modelEntry);
          addedVidModelIds.add(mediaModelId);
        }

        if (addedVidModels.length > 0) {
          models = [...addedVidModels, ...models.filter((m) => m && !addedVidModelIds.has(m.id))];
          defaults.video = addedVidModels[0]!.id;
          changed = true;
        }
      }

      if (!changed) return fileFallback;
      return {
        version: 1,
        providers,
        models,
        defaults,
      };
    },

    getWebServicesConfig(fileFallback: WebServicesFileConfig | null): WebServicesFileConfig | null {
      const raw = db.getJsonScope<Record<string, unknown>>('media_config', {});
      if (!raw || !raw.webSearch || typeof raw.webSearch !== 'object' || Array.isArray(raw.webSearch)) {
        return fileFallback;
      }
      const cur = normalizeMediaConfig(raw);
      const wsSec = resolveMediaSectionFromModelProvider(
        db,
        'webSearch',
        (cur.webSearch ?? {}) as Record<string, unknown>,
        {},
      );
      const wsConns = getResolvedConnections(wsSec);

      const prevProvs: WebProviderConfig[] = Array.isArray(fileFallback?.providers)
        ? [...fileFallback!.providers!]
        : [];
      const activeIds: string[] = [];
      let primaryFetchId: string | undefined;

      for (let i = 0; i < wsConns.length; i++) {
        const wsCfg = wsConns[i]!;
        if (wsCfg.enabled === false) continue;
        const wsProvider = typeof wsCfg.provider === 'string' ? wsCfg.provider.trim().toLowerCase() : '';
        const wsDesc = getWebSearchProviderDescriptor(wsProvider);
        if (!wsDesc || !SUPPORTED_WEB_SEARCH_ADAPTERS.has(wsDesc.adapter)) continue;
        const wsAdapter = wsDesc.adapter;

        const rawWsBase =
          (typeof wsCfg.baseUrl === 'string' && wsCfg.baseUrl.trim()) ||
          (typeof wsCfg.endpoint === 'string' && wsCfg.endpoint.trim()) ||
          wsDesc.defaultBaseUrl ||
          '';
        const wsBase = normalizeWebSearchBaseUrl(wsAdapter, rawWsBase);
        if (!wsBase && wsDesc.needsBaseUrl) continue;

        const wsKey = typeof wsCfg.apiKey === 'string' ? wsCfg.apiKey.trim() : '';
        const wsModel = typeof wsCfg.model === 'string' ? wsCfg.model.trim() : '';
        const isDefaultDeepSeek =
          wsAdapter === 'deepseek-tools' && wsBase.toLowerCase().includes('api.deepseek.com');
        const managedId =
          wsConns.length === 1 && i === 0
            ? `admin-web-${wsAdapter}`
            : `admin-web-${wsAdapter}-${wsCfg.id || i + 1}`;
        const matchIdx = prevProvs.findIndex(
          (p) =>
            p &&
            ((wsConns.length === 1 &&
              isDefaultDeepSeek &&
              (p.id === 'service-ef90c5d5' || String(p.baseUrl || '').toLowerCase().includes('api.deepseek.com'))) ||
              p.id === managedId ||
              (wsConns.length === 1 &&
                p.adapter === wsAdapter &&
                String(p.baseUrl || '').replace(/\/+$/, '').toLowerCase() === wsBase.toLowerCase() &&
                String(p.model || '') === wsModel)),
        );
        const existingProv = matchIdx >= 0 ? prevProvs[matchIdx]! : null;
        const targetId =
          (existingProv && typeof existingProv.id === 'string' && existingProv.id.trim()) ||
          (wsConns.length === 1 && isDefaultDeepSeek ? 'service-ef90c5d5' : managedId);
        const labelBase =
          (typeof wsCfg.label === 'string' && wsCfg.label.trim()) ||
          (existingProv && typeof existingProv.name === 'string' && existingProv.name.trim()) ||
          (wsAdapter === 'responses-search' && wsModel ? `Responses Search (${wsModel})` : wsDesc.label || wsAdapter);
        const wsHeaders = normalizeCustomHeaders(wsCfg.headers);
        const entry: WebProviderConfig = {
          ...(existingProv ?? {}),
          id: targetId,
          name: labelBase,
          adapter: wsAdapter,
          baseUrl: wsBase,
          enabled: wsSec.enabled !== false,
          model: wsModel,
          ...(wsKey ? { apiKey: wsKey } : {}),
          ...(wsHeaders ? { headers: wsHeaders } : {}),
        };
        if (matchIdx >= 0) {
          prevProvs[matchIdx] = entry;
        } else {
          prevProvs.push(entry);
        }
        if (wsSec.enabled !== false) {
          activeIds.push(targetId);
          if (!primaryFetchId && wsAdapter === 'deepseek-tools') {
            primaryFetchId = targetId;
          }
        }
      }

      if (activeIds.length === 0 && wsSec.enabled !== false) {
        return fileFallback;
      }

      const prevDefaults = fileFallback?.defaults ?? {};
      return {
        version: 1,
        providers: prevProvs,
        defaults: {
          ...prevDefaults,
          ...(activeIds[0] ? { search: activeIds[0] } : {}),
          ...(activeIds.length > 1 ? { searchFallbacks: activeIds.slice(1) } : {}),
          ...(primaryFetchId ? { fetch: primaryFetchId } : {}),
        },
        models: Array.isArray(fileFallback?.models) ? fileFallback!.models! : [],
      };
    },
  };
}
