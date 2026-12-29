import type { ModelProvider } from '@rokbot/protocol';
import type { MagpiePluginHost } from './magpie-plugin-host.js';
import { buildCodexOAuthHeaders, isOpenRouterBaseUrl } from './model-catalog.js';
import type { ModelOAuthManager } from './oauth-providers.js';
import { mergeProviderHeaders, resolveCommonProviderDefaultHeaders } from './provider-catalog.js';
import type { FetchLike } from './providers/types.js';

export interface ProviderRuntime {
  readonly fetchImpl?: FetchLike;
  oauthManager?: ModelOAuthManager;
  magpiePlugins?: MagpiePluginHost;
}

export function normalizeApiKeyInput(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(/^bearer\s+/i, '').trim();
  return cleaned || undefined;
}

export function normalizeOpenRouterBaseUrl(baseUrl: string): string {
  if (!isOpenRouterBaseUrl(baseUrl)) return baseUrl;
  try {
    const u = new URL(baseUrl);
    if (u.protocol === 'http:') u.protocol = 'https:';
    if (u.hostname.toLowerCase() === 'www.openrouter.ai') u.hostname = 'openrouter.ai';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return baseUrl.replace(/^http:\/\//i, 'https://').replace(/\/+$/, '');
  }
}

export function maskApiKeyPreview(key?: string): string | undefined {
  if (!key || typeof key !== 'string') return undefined;
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function resolveActiveProviderCredentials(provCfg: ModelProvider): {
  apiKey?: string;
  apiFormat: 'openai' | 'openai-responses' | 'anthropic';
  baseUrl: string;
  headers?: Record<string, string>;
  activeKeyId?: string;
} {
  const keys = Array.isArray(provCfg.apiKeys) ? provCfg.apiKeys : [];
  const activeEntry =
    keys.find((k) => k && k.active !== false && Boolean(normalizeApiKeyInput(k.apiKey))) ??
    keys.find((k) => k && Boolean(normalizeApiKeyInput(k.apiKey)));
  const apiKey = normalizeApiKeyInput(activeEntry?.apiKey) ?? normalizeApiKeyInput(provCfg.apiKey);
  const isOR = isOpenRouterBaseUrl(provCfg.baseUrl) || isOpenRouterBaseUrl(provCfg.extraEndpoints?.openai);
  const proto = activeEntry?.protocol && activeEntry.protocol !== 'any' ? activeEntry.protocol : undefined;
  let apiFormat: 'openai' | 'openai-responses' | 'anthropic' = provCfg.apiFormat;
  let baseUrl = provCfg.baseUrl;
  if (proto === 'anthropic') {
    apiFormat = 'anthropic';
    baseUrl = provCfg.extraEndpoints?.anthropic || (isOR ? 'https://openrouter.ai/api' : provCfg.baseUrl);
  } else if (proto === 'openai-responses') {
    apiFormat = 'openai-responses';
    baseUrl = provCfg.extraEndpoints?.['openai-responses'] || provCfg.baseUrl;
  } else if (proto === 'openai') {
    apiFormat = 'openai';
    baseUrl = provCfg.extraEndpoints?.openai || provCfg.baseUrl;
  }
  if (isOR || isOpenRouterBaseUrl(baseUrl)) {
    baseUrl = normalizeOpenRouterBaseUrl(baseUrl);
  }
  const catalogDefaults = resolveCommonProviderDefaultHeaders(baseUrl, [
    provCfg.baseUrl,
    provCfg.extraEndpoints?.openai,
  ]);
  if (isOR || isOpenRouterBaseUrl(baseUrl)) {
    catalogDefaults['HTTP-Referer'] ??= 'https://rokbot.dev';
    catalogDefaults['X-Title'] ??= 'RokBot';
  }
  const mergedHeaders = mergeProviderHeaders(catalogDefaults, provCfg.headers);
  return {
    ...(apiKey ? { apiKey } : {}),
    apiFormat,
    baseUrl,
    ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
    ...(activeEntry?.id ? { activeKeyId: activeEntry.id } : {}),
  };
}

export function buildOAuthHeaders(
  oauthProviderId?: string,
  accessToken?: string,
  chatgptAccountId?: string | null,
): Record<string, string> | undefined {
  if (oauthProviderId === 'github-copilot') {
    return {
      'Editor-Version': 'vscode/1.99.3',
      'Editor-Plugin-Version': 'copilot-chat/0.26.7',
      'User-Agent': 'GitHubCopilotChat/0.26.7',
      'Copilot-Integration-Id': 'vscode-chat',
      'Openai-Intent': 'conversation-panel',
      'X-GitHub-Api-Version': '2025-04-01',
    };
  }
  if (oauthProviderId === 'openai-codex' && accessToken) {
    return buildCodexOAuthHeaders(accessToken, chatgptAccountId);
  }
  if (oauthProviderId === 'anthropic-claude') {
    return {
      'anthropic-beta': 'oauth-2025-04-20',
    };
  }
  if (oauthProviderId === 'qwen-portal') {
    const ua = `QwenCode/0.10.3 (${process.platform}; ${process.arch})`;
    return {
      'X-DashScope-AuthType': 'qwen-oauth',
      'X-DashScope-CacheControl': 'enable',
      'X-DashScope-UserAgent': ua,
      'User-Agent': ua,
    };
  }
  return undefined;
}
