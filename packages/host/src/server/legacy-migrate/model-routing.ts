import { uuid } from '../../util/ids.js';
import { isPlainObject, type LegacyModelRouting, type LegacyProviderEntry } from './bundle.js';

function parseEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1);
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function normalizeApiFormat(raw: unknown): 'openai' | 'openai-responses' | 'anthropic' {
  const s = String(raw ?? 'openai').trim().toLowerCase();
  if (s === 'anthropic' || s === 'claude') return 'anthropic';
  if (s === 'openai-responses' || s === 'responses') return 'openai-responses';
  return 'openai';
}

export function parseModelEnvToRouting(modelEnvRaw: string, warnings: string[]): LegacyModelRouting | null {
  const env = parseEnvFile(modelEnvRaw);
  const routingStr = env.ROKBOT_MODEL_ROUTING || env.GROKBOT_MODEL_ROUTING || '';
  if (routingStr) {
    try {
      const parsed = JSON.parse(routingStr) as Record<string, unknown>;
      if (isPlainObject(parsed) && Array.isArray(parsed.providers) && Array.isArray(parsed.profiles)) {
        const providers: LegacyProviderEntry[] = parsed.providers
          .filter(isPlainObject)
          .map((p) => {
            const apiKey = typeof p.apiKey === 'string' && p.apiKey.length > 0 ? p.apiKey : undefined;
            return {
              id: String(p.id ?? '').trim() || `prov-${uuid().slice(0, 6)}`,
              name: String(p.name ?? p.id ?? 'Provider').trim(),
              apiFormat: normalizeApiFormat(p.apiFormat),
              baseUrl: String(p.baseUrl ?? '').trim(),
              ...(apiKey ? { apiKey, hasApiKey: true } : { hasApiKey: Boolean(p.hasApiKey) }),
              ...(typeof p.authType === 'string' ? { authType: p.authType } : {}),
              ...(typeof p.oauthProviderId === 'string' ? { oauthProviderId: p.oauthProviderId } : {}),
              ...(typeof p.oauthAccountId === 'string' ? { oauthAccountId: p.oauthAccountId } : {}),
              ...(typeof p.accountLabel === 'string' ? { accountLabel: p.accountLabel } : {}),
              ...(typeof p.oauthStatus === 'string' ? { oauthStatus: p.oauthStatus } : {}),
              ...(typeof p.oauthExpiresAtMs === 'number' ? { oauthExpiresAtMs: p.oauthExpiresAtMs } : {}),
            };
          })
          .filter((p) => p.baseUrl.length > 0);
        const profiles = parsed.profiles.filter(isPlainObject);
        const defaultRoute = isPlainObject(parsed.defaultRoute) ? parsed.defaultRoute : null;
        const botRoutes: Record<string, Record<string, unknown>> = {};
        if (isPlainObject(parsed.botRoutes)) {
          for (const [k, v] of Object.entries(parsed.botRoutes)) {
            if (isPlainObject(v)) botRoutes[k] = v;
          }
        }
        const scenarioRoutes: Record<string, Record<string, unknown>> = {};
        if (isPlainObject(parsed.scenarioRoutes)) {
          for (const [k, v] of Object.entries(parsed.scenarioRoutes)) {
            if (isPlainObject(v)) scenarioRoutes[k] = v;
          }
        }
        return {
          version: 1,
          providers,
          profiles,
          defaultRoute,
          botRoutes,
          ...(Object.keys(scenarioRoutes).length > 0 ? { scenarioRoutes } : {}),
          ...(parsed.adaptiveRouting !== undefined ? { adaptiveRouting: parsed.adaptiveRouting } : {}),
          ...(env.JEV_API_KEY ? { jevApiKey: env.JEV_API_KEY } : {}),
        };
      }
    } catch (err) {
      warnings.push(`解析 ROKBOT_MODEL_ROUTING 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Fallback to legacy OPENAI_* env vars
  const baseUrl = (env.OPENAI_BASE_URL || '').trim();
  const model = (env.OPENAI_MODEL || '').trim();
  if (!baseUrl || !model) return null;
  const apiKey = (env.OPENAI_API_KEY || '').trim();
  const ctx = Number(env.OPENAI_CONTEXT_WINDOW_TOKENS || '0');
  const providerId = 'prov-legacy';
  const profileId = 'prof-legacy-default';
  return {
    version: 1,
    providers: [
      {
        id: providerId,
        name: 'Legacy Default Provider',
        apiFormat: normalizeApiFormat(env.MODEL_API_FORMAT),
        baseUrl,
        ...(apiKey ? { apiKey, hasApiKey: true } : { hasApiKey: false }),
      },
    ],
    profiles: [
      {
        id: profileId,
        name: model,
        providerId,
        model,
        efforts: ['default'],
        ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindowTokens: ctx } : {}),
      },
    ],
    defaultRoute: { profileId, effort: 'default', fallbacks: [] },
    botRoutes: {},
    ...(env.JEV_API_KEY ? { jevApiKey: env.JEV_API_KEY } : {}),
  };
}

export function normalizeModelRoutingObject(raw: unknown): LegacyModelRouting | null {
  if (!isPlainObject(raw)) return null;
  const rawProviders = Array.isArray(raw.providers) ? raw.providers : [];
  const rawProfiles = Array.isArray(raw.profiles) ? raw.profiles : [];
  if (rawProviders.length === 0 || rawProfiles.length === 0) return null;
  const providers: LegacyProviderEntry[] = rawProviders
    .filter(isPlainObject)
    .map((p) => {
      const apiKey = typeof p.apiKey === 'string' && p.apiKey.length > 0 ? p.apiKey : undefined;
      return {
        id: String(p.id ?? '').trim() || `prov-${uuid().slice(0, 6)}`,
        name: String(p.name ?? p.id ?? 'Provider').trim(),
        apiFormat: normalizeApiFormat(p.apiFormat),
        baseUrl: String(p.baseUrl ?? '').trim(),
        ...(apiKey ? { apiKey, hasApiKey: true } : { hasApiKey: Boolean(p.hasApiKey) }),
        ...(typeof p.authType === 'string' ? { authType: p.authType } : {}),
        ...(typeof p.oauthProviderId === 'string' ? { oauthProviderId: p.oauthProviderId } : {}),
        ...(typeof p.oauthAccountId === 'string' ? { oauthAccountId: p.oauthAccountId } : {}),
        ...(typeof p.accountLabel === 'string' ? { accountLabel: p.accountLabel } : {}),
        ...(typeof p.oauthStatus === 'string' ? { oauthStatus: p.oauthStatus } : {}),
        ...(typeof p.oauthExpiresAtMs === 'number' ? { oauthExpiresAtMs: p.oauthExpiresAtMs } : {}),
      };
    })
    .filter((p) => p.baseUrl.length > 0);
  if (providers.length === 0) return null;
  const profiles = rawProfiles.filter(isPlainObject);
  const botRoutes: Record<string, Record<string, unknown>> = {};
  if (isPlainObject(raw.botRoutes)) {
    for (const [k, v] of Object.entries(raw.botRoutes)) {
      if (isPlainObject(v)) botRoutes[k] = v;
    }
  }
  const scenarioRoutes: Record<string, Record<string, unknown>> = {};
  if (isPlainObject(raw.scenarioRoutes)) {
    for (const [k, v] of Object.entries(raw.scenarioRoutes)) {
      if (isPlainObject(v)) scenarioRoutes[k] = v;
    }
  }
  return {
    version: 1,
    providers,
    profiles,
    defaultRoute: isPlainObject(raw.defaultRoute) ? raw.defaultRoute : null,
    botRoutes,
    ...(Object.keys(scenarioRoutes).length > 0 ? { scenarioRoutes } : {}),
    ...(raw.adaptiveRouting !== undefined ? { adaptiveRouting: raw.adaptiveRouting } : {}),
    ...(typeof raw.jevApiKey === 'string' && raw.jevApiKey ? { jevApiKey: raw.jevApiKey } : {}),
  };
}
