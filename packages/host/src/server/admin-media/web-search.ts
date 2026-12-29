import type { HostDatabase } from '../../storage/db.js';
import type { WebProviderConfig, WebServicesFileConfig } from '../external-services.js';
import {
  getWebSearchProviderDescriptor,
  normalizeWebSearchBaseUrl,
  SUPPORTED_WEB_SEARCH_ADAPTERS,
} from '../media-provider-registry.js';
import { resolveMediaSectionFromModelProvider } from './section-resolution.js';
import { getResolvedConnections, normalizeCustomHeaders, normalizeMediaConfig } from './sections.js';

export function resolveWebServicesConfig(
  db: HostDatabase,
  fileFallback: WebServicesFileConfig | null,
): WebServicesFileConfig | null {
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
}
