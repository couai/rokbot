import type { ModelProvider } from '@rokbot/protocol';
import { resolveActiveProviderCredentials } from '../../kernel/router.js';
import type { HostDatabase } from '../../storage/db.js';
import { MEDIA_SECTION_EXTRA_ENDPOINT_KEY, type MediaSectionKey } from '../media-provider-registry.js';
import { resolveMediaSectionFromModelProvider } from './section-resolution.js';
import { getResolvedConnections, normalizeCustomHeaders, normalizeMediaConfig } from './sections.js';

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
