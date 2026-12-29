import type { ApiFormat, OAuthProviderCatalogItem } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { badRequest } from '../../util/http.js';

export interface OAuthProviderTemplate extends OAuthProviderCatalogItem {
  authUrl: string;
  tokenUrl: string;
  exchangeUrl?: string;
  defaultClientId?: string;
  defaultClientSecret?: string;
  defaultRedirectUri?: string;
  loopbackCallbackPort?: number;
  loopbackCallbackPath?: string;
  usesJsonTokenExchange?: boolean;
  usesPkceOnDeviceFlow?: boolean;
  usesCursorPoll?: boolean;
  extraAuthParams?: Record<string, string>;
}

export const MODEL_OAUTH_PROVIDERS: readonly OAuthProviderTemplate[] = [
  {
    oauthProviderId: 'openai-codex',
    displayName: 'OpenAI / ChatGPT (OAuth)',
    flowType: 'pkce',
    apiFormat: 'openai-responses',
    defaultBaseUrl: 'https://chatgpt.com/backend-api/codex',
    authUrl: 'https://auth.openai.com/oauth/authorize',
    tokenUrl: 'https://auth.openai.com/oauth/token',
    defaultClientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
    defaultRedirectUri: 'http://localhost:1455/auth/callback',
    loopbackCallbackPort: 1455,
    loopbackCallbackPath: '/auth/callback',
    suggestedModels: ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5-mini'],
    supportsManualPaste: true,
    supportsCustomEndpoints: true,
    supportsClientSecret: false,
    defaultScopes: ['openid', 'profile', 'email', 'offline_access'],
    extraAuthParams: {
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      originator: 'codex_cli_rs',
    },
  },
  {
    oauthProviderId: 'anthropic-claude',
    displayName: 'Anthropic / Claude (OAuth)',
    flowType: 'pkce',
    apiFormat: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    authUrl: 'https://claude.ai/oauth/authorize',
    tokenUrl: 'https://console.anthropic.com/v1/oauth/token',
    defaultClientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    defaultRedirectUri: 'https://console.anthropic.com/oauth/code/callback',
    usesJsonTokenExchange: true,
    suggestedModels: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
    supportsManualPaste: true,
    supportsCustomEndpoints: true,
    supportsClientSecret: false,
    defaultScopes: ['org:create_api_key', 'user:profile', 'user:inference'],
    extraAuthParams: { code: 'true' },
  },
  {
    oauthProviderId: 'google-gemini',
    displayName: 'Google Gemini (OAuth)',
    flowType: 'pkce',
    apiFormat: 'openai',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    defaultRedirectUri: 'http://localhost:8085/oauth2callback',
    loopbackCallbackPort: 8085,
    loopbackCallbackPath: '/oauth2callback',
    suggestedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    supportsManualPaste: true,
    supportsCustomEndpoints: true,
    supportsClientSecret: true,
    defaultScopes: [
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
    ],
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  {
    oauthProviderId: 'github-copilot',
    displayName: 'GitHub Copilot (Device OAuth)',
    flowType: 'device',
    apiFormat: 'openai',
    defaultBaseUrl: 'https://api.githubcopilot.com',
    authUrl: 'https://github.com/login/device/code',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    exchangeUrl: 'https://api.github.com/copilot_internal/v2/token',
    defaultClientId: 'Iv1.b507a08c87ecfe98',
    suggestedModels: ['gpt-4.1', 'claude-sonnet-4', 'o4-mini'],
    supportsManualPaste: false,
    supportsCustomEndpoints: true,
    supportsClientSecret: false,
    defaultScopes: ['read:user'],
  },
  {
    oauthProviderId: 'cursor',
    displayName: 'Cursor (OAuth)',
    flowType: 'pkce',
    apiFormat: 'openai',
    defaultBaseUrl: 'https://api2.cursor.sh',
    authUrl: 'https://cursor.com/loginDeepControl',
    tokenUrl: 'https://api2.cursor.sh/auth/poll',
    defaultClientId: 'cursor-cli',
    usesCursorPoll: true,
    suggestedModels: ['auto', 'claude-4.5-sonnet', 'gpt-5', 'gemini-2.5-pro'],
    supportsManualPaste: true,
    supportsCustomEndpoints: false,
    supportsClientSecret: false,
    defaultScopes: [],
  },
  {
    oauthProviderId: 'qwen-portal',
    displayName: 'Qwen Portal / ModelStudio (OAuth)',
    flowType: 'device',
    apiFormat: 'openai',
    defaultBaseUrl: 'https://portal.qwen.ai/v1',
    authUrl: 'https://chat.qwen.ai/api/v1/oauth2/device/code',
    tokenUrl: 'https://chat.qwen.ai/api/v1/oauth2/token',
    defaultClientId: 'f0304373b74a44d2b584a3fb70ca9e56',
    usesPkceOnDeviceFlow: true,
    suggestedModels: ['qwen3-coder-plus', 'qwen-max'],
    supportsManualPaste: true,
    supportsCustomEndpoints: true,
    supportsClientSecret: false,
    defaultScopes: ['openid', 'profile', 'email', 'model.completion'],
  },
  {
    oauthProviderId: 'custom-oauth',
    displayName: 'Custom OAuth Provider',
    flowType: 'custom',
    apiFormat: 'openai',
    defaultBaseUrl: '',
    authUrl: '',
    tokenUrl: '',
    suggestedModels: [],
    supportsManualPaste: true,
    supportsCustomEndpoints: true,
    supportsClientSecret: true,
    defaultScopes: [],
  },
];

export function getProviderTemplate(db: HostDatabase, oauthProviderId: string): OAuthProviderTemplate {
  const tpl = MODEL_OAUTH_PROVIDERS.find((p) => p.oauthProviderId === oauthProviderId);
  if (tpl) return tpl;
  // Allow installed & enabled OAuth provider plugins to initiate sign-in flows.
  try {
    const installed = db.getJsonScope<
      Array<{
        enabled?: boolean;
        manifest?: {
          id?: string;
          name?: string;
          nameZh?: string;
          apiFormat?: ApiFormat;
          baseUrl?: string;
          defaultModels?: string[];
          authType?: string;
          oauth?: {
            flowType?: 'pkce' | 'device';
            authUrl?: string;
            tokenUrl?: string;
            clientId?: string;
            scopes?: string[];
            redirectUri?: string;
          };
        };
      }>
    >('model_provider_plugins', []);
    const match = Array.isArray(installed)
      ? installed.find(
          (ip) =>
            ip?.enabled !== false &&
            ip?.manifest?.id === oauthProviderId &&
            ip?.manifest?.authType === 'oauth' &&
            ip?.manifest?.oauth?.authUrl &&
            ip?.manifest?.oauth?.tokenUrl,
        )
      : undefined;
    if (match?.manifest?.oauth) {
      const m = match.manifest;
      const oa = m.oauth!;
      return {
        oauthProviderId: m.id!,
        displayName: m.nameZh || m.name || m.id!,
        flowType: oa.flowType === 'device' ? 'device' : 'pkce',
        apiFormat: m.apiFormat || 'openai',
        defaultBaseUrl: m.baseUrl || '',
        authUrl: oa.authUrl!,
        tokenUrl: oa.tokenUrl!,
        defaultClientId: oa.clientId,
        defaultRedirectUri: oa.redirectUri,
        suggestedModels: Array.isArray(m.defaultModels) ? [...m.defaultModels] : [],
        supportsManualPaste: true,
        supportsCustomEndpoints: true,
        supportsClientSecret: false,
        defaultScopes: Array.isArray(oa.scopes) ? [...oa.scopes] : [],
      };
    }
  } catch {
    // fall through to standard error
  }
  throw badRequest(`unsupported oauthProviderId: ${oauthProviderId}`);
}

export function listProviderCatalog(): OAuthProviderCatalogItem[] {
  return MODEL_OAUTH_PROVIDERS.map((p) => ({
    oauthProviderId: p.oauthProviderId,
    displayName: p.displayName,
    flowType: p.flowType,
    apiFormat: p.apiFormat,
    ...(p.defaultBaseUrl ? { defaultBaseUrl: p.defaultBaseUrl } : {}),
    suggestedModels: [...p.suggestedModels],
    supportsManualPaste: p.supportsManualPaste,
    supportsCustomEndpoints: p.supportsCustomEndpoints,
    supportsClientSecret: p.supportsClientSecret,
    defaultScopes: [...p.defaultScopes],
  }));
}
