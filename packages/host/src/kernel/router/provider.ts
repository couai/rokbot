import type { ModelProvider } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { isTransientNetworkError } from '../../util/fetch-retry.js';
import { OAuthTransientError, type ModelOAuthManager } from '../oauth-providers.js';
import { computeSessionPromptCacheKey } from '../providers/canonical-json.js';
import { ProviderError } from '../providers/types.js';
import { resolveActiveProviderCredentials, type ProviderRuntime } from '../router-credentials.js';

export function isOAuthProviderConnected(runtime: ProviderRuntime, p: ModelProvider): boolean {
  if (p.authType !== 'oauth' || !p.oauthAccountId) return false;
  if (runtime.oauthManager) {
    return runtime.oauthManager.hasConnectedAccount(p.oauthAccountId);
  }
  return p.oauthStatus !== 'expired' && p.oauthStatus !== 'error';
}

export function isLocalProviderBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      host === 'host.docker.internal' ||
      host.endsWith('.local')
    );
  } catch {
    return false;
  }
}

export function hasRealConfiguredKey(
  db: HostDatabase,
  isConnected: (p: ModelProvider) => boolean,
  isLocal: (baseUrl?: string) => boolean,
): boolean {
  const { config } = db.getModelConfigRow();
  const defProfile = config.defaultRoute
    ? config.profiles.find((p) => p.id === config.defaultRoute?.profileId)
    : undefined;
  const defProvider = defProfile
    ? config.providers.find((p) => p.id === defProfile.providerId)
    : undefined;
  if (defProvider && defProvider.enabled !== false && defProvider.baseUrl !== 'demo://local') {
    if (defProvider.authType === 'oauth') {
      if (isConnected(defProvider)) return true;
    } else {
      return true;
    }
  }
  return config.providers.some((p) => {
    if (p.enabled === false || p.baseUrl === 'demo://local') return false;
    if (p.authType === 'oauth') return isConnected(p);
    return (
      Boolean(resolveActiveProviderCredentials(p).apiKey) ||
      p.authType === 'none' ||
      isLocal(p.baseUrl)
    );
  });
}

export function resolveProviderToken(
  manager: ModelOAuthManager,
  provider: ModelProvider,
  accountId: string,
  forceRefresh: boolean,
) {
  return manager.resolveAccessTokenWithMeta(accountId, { forceRefresh }).catch((err) => {
    if (err instanceof ProviderError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof OAuthTransientError || isTransientNetworkError(err)) {
      throw new ProviderError(`OAuth token refresh network error: ${msg}`, null, true, provider.id);
    }
    throw new ProviderError(msg, 401, false, provider.id);
  });
}

export function magpieRequestContext(
  model: string,
  reqCtx?: { agentId?: string; metadata?: Record<string, unknown> },
) {
  const sessionMeta = {
    ...(reqCtx?.metadata ?? {}),
    ...(reqCtx?.agentId ? { agentId: reqCtx.agentId } : {}),
  };
  const sessionId =
    typeof sessionMeta.agentId === 'string' && sessionMeta.agentId.trim().length > 0
      ? computeSessionPromptCacheKey(model, undefined, undefined, sessionMeta)
      : undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    modelId: model,
    ...(reqCtx?.agentId ? { agentId: reqCtx.agentId } : {}),
  };
}
