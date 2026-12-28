import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type {
  ApiFormat,
  EffortLevel,
  ModelOAuthStatus,
  ModelProfile,
  ModelProvider,
  OAuthAccountSummary,
  OAuthProviderCatalogItem,
} from '@rokbot/protocol';
import { isBlockedIpv4, isBlockedIpv6 } from '../server/link-preview.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, conflict, notFound } from '../util/http.js';
import { newToken, uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';
import { generatePkcePair } from '../connectors/oauth.js';
import { fetchWithTransientRetry, isTransientNetworkError } from '../util/fetch-retry.js';
import {
  extractChatGptAccountIdFromToken,
  extractChatGptPlanFromToken,
  formatPlanTypeLabel,
  inferModelContextWindow,
} from './model-catalog.js';
import {
  decodeJwtExpiryMs,
  exchangeCursorApiKey,
  fetchCursorAccountIdentity,
} from './providers/cursor-adapter.js';
import { resolveModelCapabilities, summaryThresholdFor } from './providers/model-policy.js';
import type { FetchLike } from './providers/types.js';

export class OAuthTransientError extends Error {
  readonly retryable = true;
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'OAuthTransientError';
  }
}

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

const SESSION_TTL_MS = 15 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;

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

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeApiFormat(raw: unknown): ApiFormat {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'openai-chat' || val === 'openai') return 'openai';
  if (val === 'openai-responses') return 'openai-responses';
  if (val === 'anthropic') return 'anthropic';
  throw badRequest(`invalid apiFormat: ${String(raw ?? '')}`);
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isBlockedRedirectIp(host: string): boolean {
  const clean = host.split('%')[0]?.toLowerCase() ?? host.toLowerCase();
  const ipKind = net.isIP(clean);
  if (ipKind === 4) {
    const parts = clean.split('.').map(Number);
    return parts[0] === 0 || (parts[0] === 169 && parts[1] === 254);
  }
  if (ipKind === 6) {
    if (clean === '::') return true;
    // Link-local fe80::/10 (first hextet 0xfe80..0xfebf)
    const first = clean.split(':')[0] ?? '';
    if (first && /^[0-9a-f]{1,4}$/i.test(first)) {
      const val = parseInt(first, 16);
      if (val >= 0xfe80 && val <= 0xfebf) return true;
    }
    // IPv4-mapped IPv6 ::ffff:169.254.x.x or ::ffff:0.x.x.x or hex form ::ffff:a9fe:...
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean);
    if (mappedV4?.[1]) {
      const parts = mappedV4[1].split('.').map(Number);
      return parts[0] === 0 || (parts[0] === 169 && parts[1] === 254);
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
    if (mappedHex?.[1]) {
      const hi = parseInt(mappedHex[1], 16);
      if ((hi & 0xff00) === 0 || hi === 0xa9fe) return true;
    }
  }
  return false;
}

export function validateOAuthRedirectUri(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw badRequest('redirectUri is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('invalid redirectUri');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('redirectUri must not contain embedded credentials');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('redirectUri must use http or https');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw badRequest('redirectUri missing hostname');
  }
  if (
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === '0.0.0.0' ||
    host === '::'
  ) {
    throw badRequest(`blocked private or metadata address in redirectUri: ${host}`);
  }
  if (isBlockedRedirectIp(host)) {
    throw badRequest(`blocked link-local or zero IP in redirectUri: ${host}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function validateOAuthUrl(rawUrl: string, fieldName = 'url'): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw badRequest(`${fieldName} is required`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest(`invalid ${fieldName}`);
  }
  if (parsed.username || parsed.password) {
    throw badRequest(`${fieldName} must not contain embedded credentials`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw badRequest(`${fieldName} missing hostname`);
  }

  const loopback = isLoopbackHostname(host);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      throw badRequest(`${fieldName} must use https (http is only allowed for localhost or 127.0.0.1)`);
    }
    return parsed.toString().replace(/\/+$/, '');
  }
  if (parsed.protocol !== 'https:') {
    throw badRequest(`${fieldName} must use https (or http for loopback)`);
  }

  if (!loopback) {
    if (
      host === 'metadata' ||
      host === 'metadata.google.internal' ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      host === '0.0.0.0' ||
      host === '::'
    ) {
      throw badRequest(`blocked private or metadata address in ${fieldName}: ${host}`);
    }
    const ipKind = net.isIP(host);
    if (ipKind === 4 && isBlockedIpv4(host)) {
      throw badRequest(`blocked private or link-local IPv4 in ${fieldName}: ${host}`);
    }
    if (ipKind === 6 && isBlockedIpv6(host)) {
      throw badRequest(`blocked private or link-local IPv6 in ${fieldName}: ${host}`);
    }
  }
  return parsed.toString().replace(/\/+$/, '');
}

function encryptBlobJson(dataDir: string, plaintext: string): string {
  return JSON.stringify(encryptVaultSecret(dataDir, plaintext));
}

function decryptBlobJson(dataDir: string, raw: string | null | undefined): string | null {
  if (!raw) return null;
  const blob = JSON.parse(raw) as EncryptedSecretBlob;
  return decryptVaultSecret(dataDir, blob);
}

function slugify(s: string): string {
  const out = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out || 'model';
}

function makeUniqueProfileId(prefix: string, model: string, existing: Set<string>): string {
  const base = `prof-${slugify(prefix)}-${slugify(model)}`.slice(0, 64);
  if (!existing.has(base)) {
    existing.add(base);
    return base;
  }
  let idx = 2;
  while (existing.has(`${base}-${idx}`)) idx += 1;
  const candidate = `${base}-${idx}`;
  existing.add(candidate);
  return candidate;
}

export function sanitizeOAuthErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw ?? '');
  return msg
    .replace(
      /(sk-[A-Za-z0-9_-]{8,}|gh[opu]_[A-Za-z0-9_]{8,}|(?:access_token|refresh_token|client_secret|id_token|code_verifier)=[^\s&"']+)/gi,
      (m) => {
        const eqIdx = m.indexOf('=');
        return eqIdx !== -1 ? `${m.slice(0, eqIdx + 1)}[REDACTED]` : '[REDACTED]';
      },
    )
    .replace(
      /"(access_token|refresh_token|client_secret|id_token|code_verifier|accessToken|refreshToken|clientSecret|idToken)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    )
    .replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]');
}

function decodeJwtLabel(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    for (const k of ['email', 'preferred_username', 'name', 'sub']) {
      if (typeof payload[k] === 'string' && payload[k].trim()) {
        return payload[k].trim();
      }
    }
  } catch {
    // not a JWT
  }
  return null;
}

async function parseTokenResponse(resp: Response): Promise<Record<string, unknown>> {
  const raw = await resp.text();
  if (!raw.trim()) return {};
  const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded') && !raw.trim().startsWith('{')) {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      out[k] = k === 'expires_in' || k === 'interval' ? Number(v) : v;
    }
    return out;
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      out[k] = k === 'expires_in' || k === 'interval' ? Number(v) : v;
    }
    return out;
  }
}

export interface StartModelOAuthInput {
  oauthProviderId: string;
  adminUserId: string;
  origin: string;
  providerId?: string;
  providerName?: string;
  baseUrl?: string;
  apiFormat?: string;
  clientId?: string;
  clientSecret?: string;
  authUrl?: string;
  tokenUrl?: string;
  exchangeUrl?: string;
  flowType?: 'pkce' | 'device';
  scopes?: string[];
  redirectUri?: string;
  autoCreateProfiles?: boolean;
  models?: string[];
}

export interface CompleteModelOAuthInput {
  sessionId?: string;
  state?: string;
  code?: string;
  callbackUrl?: string;
  token?: string;
  accountLabel?: string;
  adminUserId?: string;
  models?: string[];
}

export interface ModelOAuthManagerOptions {
  onCompleted?: () => void;
  onAccountConnected?: (info: {
    accountId: string;
    providerId: string;
    oauthProviderId: string;
  }) => Promise<void> | void;
  enableLoopbackListeners?: boolean;
}

export class ModelOAuthManager {
  private readonly refreshLocks = new Map<string, Promise<string>>();
  private readonly loopbackListeners = new Map<
    number,
    { server: http.Server; timer: ReturnType<typeof setTimeout>; expectedPath: string }
  >();
  private readonly onCompleted?: () => void;
  private readonly onAccountConnected?: ModelOAuthManagerOptions['onAccountConnected'];
  private readonly enableLoopbackListeners: boolean;

  constructor(
    private readonly db: HostDatabase,
    private readonly fetchImpl: FetchLike = globalThis.fetch as FetchLike,
    opts: ModelOAuthManagerOptions = {},
  ) {
    this.onCompleted = opts.onCompleted;
    this.onAccountConnected = opts.onAccountConnected;
    this.enableLoopbackListeners = opts.enableLoopbackListeners ?? true;
  }

  close(): void {
    for (const [, entry] of this.loopbackListeners.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.server.close();
      } catch {
        // ignore close errors
      }
    }
    this.loopbackListeners.clear();
  }

  private async ensureLoopbackListener(port: number, expectedPath: string): Promise<boolean> {
    if (!this.enableLoopbackListeners || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return false;
    }
    const existing = this.loopbackListeners.get(port);
    if (existing) {
      clearTimeout(existing.timer);
      existing.expectedPath = expectedPath;
      existing.timer = setTimeout(() => {
        this.closeLoopbackPort(port);
      }, SESSION_TTL_MS);
      existing.timer.unref?.();
      return true;
    }

    const normalizedPath = expectedPath.replace(/\/+$/, '') || '/';
    return await new Promise<boolean>((resolve) => {
      const server = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
        const reqPath = reqUrl.pathname.replace(/\/+$/, '') || '/';
        if (reqPath !== normalizedPath && reqPath !== '/oauth/callback' && reqPath !== '/callback' && reqPath !== '/auth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const state = reqUrl.searchParams.get('state') ?? '';
        const code = reqUrl.searchParams.get('code') ?? '';
        const renderHtml = (statusCode: number, ok: boolean, title: string, detail: string) => {
          const safeTitle = escapeHtml(title);
          const safeDetail = escapeHtml(detail);
          const payload = JSON.stringify({
            type: 'rokbot-model-oauth-callback',
            ok,
            ...(ok ? {} : { error: detail }),
          })
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026');
          res.writeHead(statusCode, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>${safeTitle}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#FCFCFC;color:#141414;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
.card{max-width:420px;width:100%;background:#FFF;border:1px solid #E5E5EA;border-radius:18px;padding:28px 24px;text-align:center;box-shadow:0 14px 40px rgba(0,0,0,0.08)}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;margin-bottom:12px;background:${ok ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.12)'};color:${ok ? '#16A34A' : '#DC2626'}}
h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#6E6E73;margin:0 0 18px;word-break:break-word}
button{border:0;background:#141414;color:#FFF;padding:9px 18px;border-radius:999px;font-size:13px;font-weight:600;cursor:pointer}
</style></head>
<body><div class="card"><div class="badge">${ok ? 'Connected' : 'Authorization Failed'}</div><h1>${safeTitle}</h1><p>${safeDetail}</p><button type="button" onclick="window.close()">Close Window</button></div>
<script>(function(){try{if(window.opener&&typeof window.opener.postMessage==='function'){window.opener.postMessage(${payload},'*');}}catch(e){}})();</script>
</body></html>`);
        };

        try {
          const result = await this.completeCallbackOrManual({
            callbackUrl: reqUrl.toString(),
            state,
            code,
          });
          try {
            this.onCompleted?.();
          } catch {
            // ignore hot-reload callback errors
          }
          renderHtml(
            200,
            true,
            'Model OAuth Connected',
            `Account "${result.account.accountLabel}" is now linked to provider ${result.providerId}. You can close this window.`,
          );
          const closeLater = setTimeout(() => {
            if (!this.hasPendingSessionsOnPort(port)) {
              this.closeLoopbackPort(port);
            }
          }, 1200);
          closeLater.unref?.();
        } catch (err) {
          const msg = sanitizeOAuthErrorMessage(err);
          const st = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 400;
          renderHtml(st, false, 'Model OAuth Error', msg);
        }
      });

      const onError = () => {
        try {
          server.close();
        } catch {
          // ignore
        }
        resolve(false);
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        server.on('error', () => {
          this.closeLoopbackPort(port);
        });
        server.unref?.();
        const timer = setTimeout(() => {
          this.closeLoopbackPort(port);
        }, SESSION_TTL_MS);
        timer.unref?.();
        this.loopbackListeners.set(port, { server, timer, expectedPath: normalizedPath });
        resolve(true);
      });
    });
  }

  private hasPendingSessionsOnPort(port: number): boolean {
    try {
      const rows = this.db.db
        .prepare("SELECT redirect_uri FROM model_oauth_sessions WHERE status = 'pending' AND expires_at_ms > ?")
        .all(Date.now()) as Array<{ redirect_uri: string | null }>;
      return rows.some((r) => {
        if (!r.redirect_uri) return false;
        try {
          const u = new URL(r.redirect_uri);
          return Number(u.port) === port;
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  }

  private closeLoopbackPort(port: number): void {
    const entry = this.loopbackListeners.get(port);
    if (!entry) return;
    this.loopbackListeners.delete(port);
    clearTimeout(entry.timer);
    try {
      entry.server.close();
    } catch {
      // ignore
    }
  }

  getTemplate(oauthProviderId: string): OAuthProviderTemplate {
    const tpl = MODEL_OAUTH_PROVIDERS.find((p) => p.oauthProviderId === oauthProviderId);
    if (tpl) return tpl;
    // Allow installed & enabled OAuth provider plugins to initiate sign-in flows.
    try {
      const installed = this.db.getJsonScope<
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

  listCatalog(): { catalog: OAuthProviderCatalogItem[]; accounts: OAuthAccountSummary[] } {
    const catalog: OAuthProviderCatalogItem[] = MODEL_OAUTH_PROVIDERS.map((p) => ({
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
    return { catalog, accounts: this.listAccounts() };
  }

  listAccounts(): OAuthAccountSummary[] {
    const rows = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts ORDER BY created_at_ms DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapAccountSummary(r));
  }

  getAccountSummary(accountId: string): OAuthAccountSummary | null {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    return row ? this.mapAccountSummary(row) : null;
  }

  hasConnectedAccount(accountId: string): boolean {
    if (!accountId) return false;
    const row = this.db.db
      .prepare('SELECT status FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as { status: string } | undefined;
    return Boolean(row && (row.status === 'connected' || row.status === 'expiring'));
  }

  isModelOAuthState(state: string): boolean {
    if (!state) return false;
    const row = this.db.db
      .prepare('SELECT session_id FROM model_oauth_sessions WHERE state = ?')
      .get(state) as { session_id: string } | undefined;
    return Boolean(row);
  }

  async startSession(input: StartModelOAuthInput): Promise<Record<string, unknown>> {
    this.pruneExpiredSessions();
    const tpl = this.getTemplate(input.oauthProviderId);

    const isCustom = tpl.oauthProviderId === 'custom-oauth';
    const flowType: 'pkce' | 'device' =
      isCustom
        ? input.flowType === 'device'
          ? 'device'
          : 'pkce'
        : tpl.flowType === 'device'
          ? 'device'
          : 'pkce';

    const apiFormat = input.apiFormat !== undefined ? normalizeApiFormat(input.apiFormat) : tpl.apiFormat;
    const rawBaseUrl = input.baseUrl?.trim() || tpl.defaultBaseUrl;
    if (!rawBaseUrl) {
      throw badRequest('baseUrl is required');
    }
    const baseUrl = validateOAuthUrl(rawBaseUrl, 'baseUrl');

    const rawAuthUrl = input.authUrl?.trim() || tpl.authUrl;
    const rawTokenUrl = input.tokenUrl?.trim() || tpl.tokenUrl;
    if (!rawAuthUrl) {
      throw badRequest('authUrl is required');
    }
    if (!rawTokenUrl) {
      throw badRequest('tokenUrl is required');
    }
    const authUrl = validateOAuthUrl(rawAuthUrl, 'authUrl');
    const tokenUrl = validateOAuthUrl(rawTokenUrl, 'tokenUrl');
    const exchangeUrl =
      input.exchangeUrl?.trim() || tpl.exchangeUrl
        ? validateOAuthUrl(input.exchangeUrl?.trim() || tpl.exchangeUrl!, 'exchangeUrl')
        : null;

    const envClientId =
      tpl.oauthProviderId === 'google-gemini'
        ? process.env.ROKBOT_GEMINI_OAUTH_CLIENT_ID?.trim() ||
          process.env.GEMINI_OAUTH_CLIENT_ID?.trim() ||
          process.env.GEMINI_CLI_OAUTH_CLIENT_ID?.trim() ||
          ''
        : '';
    const envClientSecret =
      tpl.oauthProviderId === 'google-gemini'
        ? process.env.ROKBOT_GEMINI_OAUTH_CLIENT_SECRET?.trim() ||
          process.env.GEMINI_OAUTH_CLIENT_SECRET?.trim() ||
          process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET?.trim() ||
          ''
        : '';
    const clientId = input.clientId?.trim() || envClientId || tpl.defaultClientId || '';
    if (!clientId) {
      throw badRequest('clientId is required');
    }
    const clientSecret =
      input.clientSecret?.trim() ||
      (!input.clientId?.trim() ? envClientSecret || tpl.defaultClientSecret || '' : '');
    const clientSecretEnc = clientSecret ? encryptBlobJson(this.db.dataDir, clientSecret) : null;

    const scopes =
      Array.isArray(input.scopes) && input.scopes.length > 0
        ? input.scopes.map((s) => String(s).trim()).filter(Boolean)
        : [...tpl.defaultScopes];

    const providerId = input.providerId?.trim() || `prov-oauth-${tpl.oauthProviderId}`;
    const providerName = input.providerName?.trim() || tpl.displayName;
    const rawRedirectUri =
      input.redirectUri?.trim() ||
      tpl.defaultRedirectUri ||
      (input.origin ? `${input.origin.replace(/\/+$/, '')}/oauth/callback` : '');
    const redirectUri = flowType === 'device' ? rawRedirectUri : validateOAuthRedirectUri(rawRedirectUri);

    const sessionId = `moauth_sess_${uuid().slice(0, 16)}`;
    const state = newToken();
    const now = Date.now();
    const expiresAtMs = now + SESSION_TTL_MS;
    const autoCreateProfiles = input.autoCreateProfiles !== false ? 1 : 0;

    if (tpl.usesCursorPoll) {
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const pollUuid = randomUUID();
      const auth = new URL(authUrl);
      auth.searchParams.set('challenge', codeChallenge);
      auth.searchParams.set('uuid', pollUuid);
      auth.searchParams.set('mode', 'login');
      auth.searchParams.set('redirectTarget', 'cli');

      this.db.db
        .prepare(
          `INSERT INTO model_oauth_sessions (
            session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
            api_format, base_url, auth_url, token_url, exchange_url, client_id, client_secret_enc,
            scopes_json, redirect_uri, code_verifier, device_code, interval_sec, auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'pkce', ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, 2, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          sessionId,
          state,
          input.adminUserId,
          tpl.oauthProviderId,
          providerId,
          providerName,
          apiFormat,
          baseUrl,
          authUrl,
          tokenUrl,
          clientId,
          JSON.stringify(scopes),
          'https://cursor.com/loginDeepControl',
          codeVerifier,
          pollUuid,
          autoCreateProfiles,
          now,
          expiresAtMs,
          now,
        );

      return {
        ok: true,
        sessionId,
        flow: 'cursor-poll',
        oauthProviderId: tpl.oauthProviderId,
        providerId,
        state,
        authorizeUrl: auth.toString(),
        supportsManualPaste: true,
        intervalSec: 2,
        expiresAtMs,
      };
    }

    if (flowType === 'pkce') {
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const auth = new URL(authUrl);
      auth.searchParams.set('response_type', 'code');
      auth.searchParams.set('client_id', clientId);
      auth.searchParams.set('redirect_uri', redirectUri);
      auth.searchParams.set('state', state);
      auth.searchParams.set('code_challenge', codeChallenge);
      auth.searchParams.set('code_challenge_method', 'S256');
      if (scopes.length > 0) {
        auth.searchParams.set('scope', scopes.join(' '));
      }
      if (tpl.extraAuthParams) {
        for (const [k, v] of Object.entries(tpl.extraAuthParams)) {
          auth.searchParams.set(k, v);
        }
      }

      this.db.db
        .prepare(
          `INSERT INTO model_oauth_sessions (
            session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
            api_format, base_url, auth_url, token_url, exchange_url, client_id, client_secret_enc,
            scopes_json, redirect_uri, code_verifier, auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'pkce', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          sessionId,
          state,
          input.adminUserId,
          tpl.oauthProviderId,
          providerId,
          providerName,
          apiFormat,
          baseUrl,
          authUrl,
          tokenUrl,
          exchangeUrl,
          clientId,
          clientSecretEnc,
          JSON.stringify(scopes),
          redirectUri,
          codeVerifier,
          autoCreateProfiles,
          now,
          expiresAtMs,
          now,
        );

      let loopbackListening = false;
      try {
        const parsedRedir = new URL(redirectUri);
        const port = parsedRedir.port ? Number(parsedRedir.port) : 0;
        if (
          parsedRedir.protocol === 'http:' &&
          isLoopbackHostname(parsedRedir.hostname) &&
          port > 0
        ) {
          loopbackListening = await this.ensureLoopbackListener(port, parsedRedir.pathname || '/');
        }
      } catch {
        // ignore invalid loopback parse
      }

      return {
        ok: true,
        sessionId,
        flow: 'pkce',
        oauthProviderId: tpl.oauthProviderId,
        providerId,
        state,
        authorizeUrl: auth.toString(),
        redirectUri,
        loopbackListening,
        supportsManualPaste: true,
        expiresAtMs,
      };
    }

    // RFC 8628 Device Code Flow (with optional PKCE for Qwen Portal)
    const deviceParams = new URLSearchParams({ client_id: clientId });
    if (scopes.length > 0) {
      deviceParams.set('scope', scopes.join(' '));
    }
    let deviceCodeVerifier: string | null = null;
    if (tpl.usesPkceOnDeviceFlow) {
      const pkce = generatePkcePair();
      deviceCodeVerifier = pkce.codeVerifier;
      deviceParams.set('code_challenge', pkce.codeChallenge);
      deviceParams.set('code_challenge_method', 'S256');
    }
    const resp = await this.fetchImpl(authUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: deviceParams.toString(),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw badRequest(`OAuth device authorization start failed (${resp.status}): ${txt.slice(0, 200)}`);
    }
    const devJson = await parseTokenResponse(resp);
    const deviceCode = typeof devJson.device_code === 'string' ? devJson.device_code : '';
    const userCode = typeof devJson.user_code === 'string' ? devJson.user_code : '';
    const verificationUri =
      typeof devJson.verification_uri === 'string'
        ? devJson.verification_uri
        : typeof devJson.verification_url === 'string'
          ? devJson.verification_url
          : '';
    const verificationUriComplete =
      typeof devJson.verification_uri_complete === 'string' ? devJson.verification_uri_complete : undefined;
    const expiresInSec =
      typeof devJson.expires_in === 'number' && Number.isFinite(devJson.expires_in) ? devJson.expires_in : 900;
    const intervalSec =
      typeof devJson.interval === 'number' && Number.isFinite(devJson.interval) ? devJson.interval : 5;

    if (!deviceCode || !userCode || !verificationUri) {
      throw badRequest('OAuth device endpoint did not return device_code, user_code, and verification_uri');
    }

    const devExpiresAtMs = Math.min(expiresAtMs, now + expiresInSec * 1000);
    this.db.db
      .prepare(
        `INSERT INTO model_oauth_sessions (
          session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
          api_format, base_url, auth_url, token_url, exchange_url, client_id, client_secret_enc,
          scopes_json, redirect_uri, code_verifier, device_code, user_code, verification_uri, verification_uri_complete,
          interval_sec, auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'device', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        sessionId,
        state,
        input.adminUserId,
        tpl.oauthProviderId,
        providerId,
        providerName,
        apiFormat,
        baseUrl,
        authUrl,
        tokenUrl,
        exchangeUrl,
        clientId,
        clientSecretEnc,
        JSON.stringify(scopes),
        redirectUri,
        deviceCodeVerifier,
        deviceCode,
        userCode,
        verificationUri,
        verificationUriComplete ?? null,
        intervalSec,
        autoCreateProfiles,
        now,
        devExpiresAtMs,
        now,
      );

    return {
      ok: true,
      sessionId,
      flow: 'device',
      oauthProviderId: tpl.oauthProviderId,
      providerId,
      userCode,
      verificationUri,
      ...(verificationUriComplete ? { verificationUriComplete } : {}),
      expiresInSec,
      intervalSec,
      expiresAtMs: devExpiresAtMs,
    };
  }

  async getSessionStatus(sessionId: string): Promise<Record<string, unknown>> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth session not found: ${sessionId}`);
    }

    const status = String(row.status);
    const flow = String(row.flow_type);
    const now = Date.now();

    if (status === 'completed') {
      const account = row.account_id ? this.getAccountSummary(String(row.account_id)) : null;
      return {
        ok: true,
        sessionId,
        flow,
        status: 'completed',
        providerId: row.provider_id ? String(row.provider_id) : undefined,
        account,
      };
    }

    if (status === 'failed' || status === 'expired') {
      return {
        ok: true,
        sessionId,
        flow,
        status,
        error: row.error ? String(row.error) : undefined,
      };
    }

    if (status === 'exchanging') {
      return {
        ok: true,
        sessionId,
        flow,
        status: 'pending',
      };
    }

    if (Number(row.expires_at_ms) <= now) {
      this.db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'OAuth session expired', updated_at_ms = ? WHERE session_id = ?")
        .run(now, sessionId);
      return {
        ok: true,
        sessionId,
        flow,
        status: 'expired',
        error: 'OAuth session expired',
      };
    }

    if (String(row.oauth_provider_id) === 'cursor' && row.device_code) {
      return await this.pollCursorSessionOnce(row);
    }

    if (flow === 'device' && row.device_code) {
      const pollResult = await this.pollDeviceSessionOnce(row);
      return pollResult;
    }

    return {
      ok: true,
      sessionId,
      flow,
      status: 'pending',
      state: String(row.state),
      ...(row.user_code ? { userCode: String(row.user_code) } : {}),
      ...(row.verification_uri ? { verificationUri: String(row.verification_uri) } : {}),
      ...(row.verification_uri_complete ? { verificationUriComplete: String(row.verification_uri_complete) } : {}),
      ...(row.interval_sec ? { intervalSec: Number(row.interval_sec) } : {}),
    };
  }

  private async pollCursorSessionOnce(row: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = String(row.session_id);
    const tokenUrl = String(row.token_url);
    const pollUuid = String(row.device_code ?? '');
    const codeVerifier = String(row.code_verifier ?? '');
    const pollUrl = `${tokenUrl}?uuid=${encodeURIComponent(pollUuid)}&verifier=${encodeURIComponent(codeVerifier)}`;
    const now = Date.now();

    let resp: Response;
    try {
      resp = await this.fetchImpl(pollUrl, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
      });
    } catch {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }

    if (resp.status === 404) {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }
    if (resp.status === 403) {
      this.db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'failed', error = 'Cursor denied authorization (403)', updated_at_ms = ? WHERE session_id = ?")
        .run(now, sessionId);
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'failed', error: 'Cursor denied authorization (403)' };
    }
    if (!resp.ok) {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }

    const tokJsonRaw = (await resp.json().catch(() => null)) as {
      accessToken?: unknown;
      refreshToken?: unknown;
    } | null;
    const accessToken = typeof tokJsonRaw?.accessToken === 'string' ? tokJsonRaw.accessToken.trim() : '';
    const refreshToken = typeof tokJsonRaw?.refreshToken === 'string' ? tokJsonRaw.refreshToken.trim() : '';
    if (!accessToken) {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }

    const claimed = this.claimPendingSession(sessionId, String(row.state));
    if (!claimed) {
      const latest = this.db.db
        .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
        .get(sessionId) as Record<string, unknown> | undefined;
      if (latest && latest.status === 'completed') {
        return {
          ok: true,
          sessionId,
          flow: 'cursor-poll',
          status: 'completed',
          providerId: latest.provider_id ? String(latest.provider_id) : undefined,
          account: latest.account_id ? this.getAccountSummary(String(latest.account_id)) : null,
        };
      }
      throw conflict('OAuth session already consumed');
    }

    try {
      const identity = await fetchCursorAccountIdentity(accessToken, this.fetchImpl).catch(() => ({} as { email?: string; plan?: string }));
      const expiresAtMs = decodeJwtExpiryMs(accessToken);
      const completed = await this.finalizeAccountFromTokenPayload(
        row,
        {
          access_token: accessToken,
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          ...(expiresAtMs ? { expires_in: Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000)) } : {}),
          ...(identity.plan ? { plan_type: identity.plan } : {}),
        },
        { accountLabel: identity.email || undefined },
      );
      return {
        ok: true,
        sessionId,
        flow: 'cursor-poll',
        status: 'completed',
        newlyCompleted: true,
        ...completed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.db
        .prepare(
          "UPDATE model_oauth_sessions SET status = 'failed', error = ?, code_verifier = NULL, client_secret_enc = NULL, device_code = NULL, updated_at_ms = ? WHERE session_id = ?",
        )
        .run(msg.slice(0, 500), Date.now(), sessionId);
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'failed', error: msg };
    }
  }

  private async pollDeviceSessionOnce(row: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = String(row.session_id);
    const tokenUrl = String(row.token_url);
    const clientId = String(row.client_id ?? '');
    const deviceCode = String(row.device_code ?? '');
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: clientId,
    });
    const clientSecret = decryptBlobJson(this.db.dataDir, row.client_secret_enc as string | null);
    if (clientSecret) {
      form.set('client_secret', clientSecret);
    }
    const codeVerifier = typeof row.code_verifier === 'string' ? row.code_verifier.trim() : '';
    if (codeVerifier) {
      form.set('code_verifier', codeVerifier);
    }

    const resp = await this.fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });
    const tokJson = await parseTokenResponse(resp);
    const now = Date.now();

    if (typeof tokJson.access_token === 'string' && tokJson.access_token.trim()) {
      // Atomically claim the pending session
      const claimed = this.claimPendingSession(sessionId, String(row.state));
      if (!claimed) {
        const latest = this.db.db
          .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
          .get(sessionId) as Record<string, unknown> | undefined;
        if (latest && latest.status === 'completed') {
          return {
            ok: true,
            sessionId,
            flow: 'device',
            status: 'completed',
            providerId: latest.provider_id ? String(latest.provider_id) : undefined,
            account: latest.account_id ? this.getAccountSummary(String(latest.account_id)) : null,
          };
        }
        throw conflict('OAuth session already consumed');
      }
      try {
        const completed = await this.finalizeAccountFromTokenPayload(row, tokJson);
        return {
          ok: true,
          sessionId,
          flow: 'device',
          status: 'completed',
          newlyCompleted: true,
          ...completed,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db.db
          .prepare(
            "UPDATE model_oauth_sessions SET status = 'failed', error = ?, code_verifier = NULL, client_secret_enc = NULL, device_code = NULL, updated_at_ms = ? WHERE session_id = ?",
          )
          .run(msg.slice(0, 500), Date.now(), sessionId);
        return {
          ok: true,
          sessionId,
          flow: 'device',
          status: 'failed',
          error: msg,
        };
      }
    }

    const errCode = typeof tokJson.error === 'string' ? tokJson.error : '';
    if (errCode === 'authorization_pending' || errCode === 'slow_down') {
      const nextInterval =
        errCode === 'slow_down' ? Number(row.interval_sec ?? 5) + 5 : Number(row.interval_sec ?? 5);
      if (errCode === 'slow_down') {
        this.db.db
          .prepare('UPDATE model_oauth_sessions SET interval_sec = ?, updated_at_ms = ? WHERE session_id = ?')
          .run(nextInterval, now, sessionId);
      }
      return {
        ok: true,
        sessionId,
        flow: 'device',
        status: 'pending',
        userCode: row.user_code ? String(row.user_code) : undefined,
        verificationUri: row.verification_uri ? String(row.verification_uri) : undefined,
        verificationUriComplete: row.verification_uri_complete ? String(row.verification_uri_complete) : undefined,
        intervalSec: nextInterval,
      };
    }

    if (errCode === 'expired_token') {
      this.db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'Device code expired', updated_at_ms = ? WHERE session_id = ?")
        .run(now, sessionId);
      return { ok: true, sessionId, flow: 'device', status: 'expired', error: 'Device code expired' };
    }

    const errDesc =
      typeof tokJson.error_description === 'string'
        ? tokJson.error_description
        : errCode || `HTTP ${resp.status}`;
    if (!resp.ok || errCode) {
      this.db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'failed', error = ?, updated_at_ms = ? WHERE session_id = ?")
        .run(errDesc, now, sessionId);
      return { ok: true, sessionId, flow: 'device', status: 'failed', error: errDesc };
    }

    return { ok: true, sessionId, flow: 'device', status: 'pending' };
  }

  private claimPendingSession(sessionId: string, state: string): boolean {
    const tx = this.db.db.transaction(() => {
      const now = Date.now();
      const res = this.db.db
        .prepare(
          `UPDATE model_oauth_sessions
           SET status = 'exchanging', updated_at_ms = ?
           WHERE session_id = ? AND state = ? AND status = 'pending' AND expires_at_ms > ?`,
        )
        .run(now, sessionId, state, now);
      return res.changes === 1;
    });
    return tx();
  }

  async completeCallbackOrManual(input: CompleteModelOAuthInput): Promise<{
    ok: true;
    sessionId: string;
    status: 'completed';
    providerId: string;
    account: OAuthAccountSummary;
    profilesCreated: ModelProfile[];
    oauthProviderId: string;
  }> {
    let code = typeof input.code === 'string' ? input.code.trim() : '';
    let state = typeof input.state === 'string' ? input.state.trim() : '';
    let callbackError = '';

    if (typeof input.callbackUrl === 'string' && input.callbackUrl.trim()) {
      let parsedCb: URL;
      try {
        parsedCb = new URL(input.callbackUrl.trim());
      } catch {
        // Support query-only strings like "?code=...&state=..."
        try {
          parsedCb = new URL(`http://localhost/oauth/callback${input.callbackUrl.trim().startsWith('?') ? '' : '?'}${input.callbackUrl.trim()}`);
        } catch {
          throw badRequest('invalid callbackUrl');
        }
      }
      const errParam = parsedCb.searchParams.get('error');
      const errDesc = parsedCb.searchParams.get('error_description');
      if (errParam) {
        callbackError = errDesc ? `${errParam}: ${errDesc}` : errParam;
      }
      if (!code) code = (parsedCb.searchParams.get('code') ?? '').trim();
      if (!state) state = (parsedCb.searchParams.get('state') ?? '').trim();
      if (!code && parsedCb.hash) {
        const hashParams = new URLSearchParams(parsedCb.hash.replace(/^#/, ''));
        if (!code) code = (hashParams.get('code') ?? '').trim();
        if (!state) state = (hashParams.get('state') ?? '').trim();
      }
    }

    // Anthropic `code#state` split parsing
    if (!input.token && code.includes('#')) {
      const hashIdx = code.indexOf('#');
      const rawCode = code.slice(0, hashIdx).trim();
      const codeState = code.slice(hashIdx + 1).trim();
      if (!codeState) {
        throw badRequest('OAuth state missing in code#state');
      }
      if (state && codeState !== state) {
        throw badRequest('OAuth state mismatch in code#state');
      }
      code = rawCode;
      if (!state) {
        state = codeState;
      }
    }

    let row: Record<string, unknown> | undefined;
    if (input.sessionId) {
      row = this.db.db
        .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
        .get(input.sessionId) as Record<string, unknown> | undefined;
    } else if (state) {
      row = this.db.db
        .prepare('SELECT * FROM model_oauth_sessions WHERE state = ?')
        .get(state) as Record<string, unknown> | undefined;
    }

    if (!row) {
      throw notFound('invalid or expired OAuth session');
    }
    const sessionId = String(row.session_id);
    const expectedState = String(row.state);

    if (input.adminUserId && String(row.admin_user_id) !== input.adminUserId) {
      throw badRequest('OAuth session belongs to a different admin user');
    }
    if (state && state !== expectedState) {
      throw badRequest('OAuth state mismatch');
    }
    if (String(row.status) !== 'pending') {
      throw conflict('OAuth state has already been used or closed');
    }
    if (Number(row.expires_at_ms) <= Date.now()) {
      this.db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'OAuth session expired', updated_at_ms = ? WHERE session_id = ?")
        .run(Date.now(), sessionId);
      throw notFound('OAuth session expired');
    }

    if (callbackError) {
      this.db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'failed', error = ?, updated_at_ms = ? WHERE session_id = ?")
        .run(callbackError, Date.now(), sessionId);
      throw badRequest(callbackError);
    }

    const directToken = typeof input.token === 'string' ? input.token.trim() : '';
    if (!directToken && !code) {
      throw badRequest('authorization code or token is required');
    }

    const claimed = this.claimPendingSession(sessionId, expectedState);
    if (!claimed) {
      throw conflict('OAuth state has already been consumed');
    }

    try {
      let tokJson: Record<string, unknown>;
      let cursorEmailOverride: string | undefined;
      if (String(row.oauth_provider_id) === 'cursor') {
        const rawSecret = directToken || code;
        let accessToken = rawSecret;
        let expiresAtMs: number | null = decodeJwtExpiryMs(rawSecret);
        if (rawSecret.startsWith('key_')) {
          const exchanged = await exchangeCursorApiKey(rawSecret, this.fetchImpl);
          accessToken = exchanged.accessToken;
          expiresAtMs = exchanged.expiresAtMs;
        }
        const identity = await fetchCursorAccountIdentity(accessToken, this.fetchImpl).catch(
          () => ({} as { email?: string; plan?: string }),
        );
        cursorEmailOverride = identity.email;
        tokJson = {
          access_token: accessToken,
          token_type: 'Bearer',
          ...(expiresAtMs ? { expires_in: Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000)) } : {}),
          ...(identity.plan ? { plan_type: identity.plan } : {}),
        };
      } else if (directToken) {
        tokJson = {
          access_token: directToken,
          token_type: 'Bearer',
        };
      } else {
        const tpl = this.getTemplate(String(row.oauth_provider_id));
        const tokenUrl = String(row.token_url);
        const clientId = String(row.client_id ?? '');
        const redirectUri = String(row.redirect_uri ?? '');
        const codeVerifier = String(row.code_verifier ?? '');
        const clientSecret = decryptBlobJson(this.db.dataDir, row.client_secret_enc as string | null);

        let resp: Response;
        if (tpl.usesJsonTokenExchange) {
          const jsonBody: Record<string, unknown> = {
            grant_type: 'authorization_code',
            code,
            state: expectedState,
            client_id: clientId,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier,
          };
          if (clientSecret) jsonBody.client_secret = clientSecret;
          resp = await this.fetchImpl(tokenUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...(tpl.oauthProviderId === 'anthropic-claude' ? { 'anthropic-beta': 'oauth-2025-04-20' } : {}),
            },
            body: JSON.stringify(jsonBody),
          });
        } else {
          const form = new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: codeVerifier,
          });
          if (clientSecret) form.set('client_secret', clientSecret);
          resp = await this.fetchImpl(tokenUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: form.toString(),
          });
        }

        if (!resp.ok) {
          const errTxt = await resp.text();
          throw badRequest(`OAuth token exchange failed (${resp.status}): ${errTxt.slice(0, 240)}`);
        }
        tokJson = await parseTokenResponse(resp);
        if (!tokJson.access_token || typeof tokJson.access_token !== 'string') {
          const errMsg =
            typeof tokJson.error_description === 'string'
              ? tokJson.error_description
              : typeof tokJson.error === 'string'
                ? tokJson.error
                : 'missing access_token in OAuth response';
          throw badRequest(errMsg);
        }
      }

      const completed = await this.finalizeAccountFromTokenPayload(row, tokJson, {
        accountLabel: input.accountLabel || cursorEmailOverride,
        models: input.models,
      });
      return {
        ok: true,
        sessionId,
        status: 'completed',
        oauthProviderId: String(row.oauth_provider_id),
        ...completed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.db
        .prepare(
          "UPDATE model_oauth_sessions SET status = 'failed', error = ?, code_verifier = NULL, client_secret_enc = NULL, device_code = NULL, updated_at_ms = ? WHERE session_id = ?",
        )
        .run(msg.slice(0, 500), Date.now(), sessionId);
      throw err;
    }
  }

  private async exchangeCopilotRuntimeToken(
    exchangeUrl: string,
    githubAccessToken: string,
  ): Promise<{ token: string; expiresAtMs: number; apiBaseUrl?: string }> {
    const resp = await fetchWithTransientRetry(
      this.fetchImpl,
      exchangeUrl,
      {
        method: 'GET',
        headers: {
          Authorization: `token ${githubAccessToken}`,
          Accept: 'application/json',
          'Editor-Version': 'vscode/1.99.3',
          'Editor-Plugin-Version': 'copilot-chat/0.26.7',
          'User-Agent': 'GitHubCopilotChat/0.26.7',
          'X-GitHub-Api-Version': '2025-04-01',
        },
      },
      { delaysMs: [350, 1000], retryOn5xx: true },
    );
    if (!resp.ok) {
      const txt = await resp.text();
      if (resp.status >= 500 || resp.status === 429) {
        throw new OAuthTransientError(
          `GitHub Copilot token exchange failed (${resp.status}): ${txt.slice(0, 200)}`,
          resp.status,
        );
      }
      throw badRequest(`GitHub Copilot token exchange failed (${resp.status}): ${txt.slice(0, 200)}`);
    }
    const json = (await resp.json()) as {
      token?: unknown;
      expires_at?: unknown;
      endpoints?: { api?: unknown };
    };
    const token = typeof json.token === 'string' ? json.token.trim() : '';
    if (!token) {
      throw badRequest('GitHub Copilot token exchange returned empty token');
    }
    let expiresAtMs = Date.now() + 25 * 60_000;
    if (typeof json.expires_at === 'number' && Number.isFinite(json.expires_at)) {
      expiresAtMs = json.expires_at > 1e12 ? json.expires_at : json.expires_at * 1000;
    } else if (typeof json.expires_at === 'string') {
      const parsed = Date.parse(json.expires_at);
      if (Number.isFinite(parsed)) expiresAtMs = parsed;
    }
    let apiBaseUrl: string | undefined;
    if (typeof json.endpoints?.api === 'string' && json.endpoints.api.trim()) {
      try {
        apiBaseUrl = validateOAuthUrl(json.endpoints.api.trim(), 'copilotApiUrl');
      } catch {
        apiBaseUrl = undefined;
      }
    }
    return { token, expiresAtMs, ...(apiBaseUrl ? { apiBaseUrl } : {}) };
  }

  private async finalizeAccountFromTokenPayload(
    sessionRow: Record<string, unknown>,
    tokJson: Record<string, unknown>,
    opts: { accountLabel?: string; models?: string[] } = {},
  ): Promise<{ providerId: string; account: OAuthAccountSummary; profilesCreated: ModelProfile[] }> {
    const sessionId = String(sessionRow.session_id);
    const oauthProviderId = String(sessionRow.oauth_provider_id);
    const tpl = this.getTemplate(oauthProviderId);
    const providerId = String(sessionRow.provider_id || `prov-oauth-${oauthProviderId}`);
    const providerName = String(sessionRow.provider_name || tpl.displayName);
    const apiFormat = normalizeApiFormat(sessionRow.api_format);
    const baseUrl = String(sessionRow.base_url);
    const authMode = String(sessionRow.flow_type) === 'device' ? 'device' : 'pkce';
    const clientId = sessionRow.client_id ? String(sessionRow.client_id) : null;
    const clientSecretEnc = sessionRow.client_secret_enc ? String(sessionRow.client_secret_enc) : null;
    const tokenUrl = String(sessionRow.token_url);
    const exchangeUrl = sessionRow.exchange_url ? String(sessionRow.exchange_url) : null;
    const scopes = (() => {
      try {
        return JSON.parse(String(sessionRow.scopes_json ?? '[]')) as string[];
      } catch {
        return [];
      }
    })();

    const accessToken = String(tokJson.access_token ?? '').trim();
    const refreshToken = typeof tokJson.refresh_token === 'string' && tokJson.refresh_token.trim()
      ? tokJson.refresh_token.trim()
      : null;

    let expiresAtMs: number | null =
      typeof tokJson.expires_in === 'number' && Number.isFinite(tokJson.expires_in)
        ? Date.now() + tokJson.expires_in * 1000
        : decodeJwtExpiryMs(accessToken);

    let exchangeTokenEnc: string | null = null;
    let effectiveBaseUrl = baseUrl;
    if (oauthProviderId === 'github-copilot' && exchangeUrl) {
      const exchanged = await this.exchangeCopilotRuntimeToken(exchangeUrl, accessToken);
      exchangeTokenEnc = encryptBlobJson(this.db.dataDir, exchanged.token);
      expiresAtMs = exchanged.expiresAtMs;
      if (exchanged.apiBaseUrl) {
        effectiveBaseUrl = exchanged.apiBaseUrl;
      }
    }
    if (oauthProviderId === 'qwen-portal' && typeof tokJson.resource_url === 'string' && tokJson.resource_url.trim()) {
      const rawRes = tokJson.resource_url.trim();
      const withScheme = /^https?:\/\//i.test(rawRes) ? rawRes : `https://${rawRes}`;
      try {
        const u = new URL(withScheme);
        const normalizedPath = u.pathname && u.pathname !== '/' ? u.pathname : '/v1';
        u.pathname = normalizedPath;
        effectiveBaseUrl = validateOAuthUrl(u.toString(), 'resourceUrl');
      } catch {
        // keep configured defaultBaseUrl
      }
    }

    const accountObj =
      tokJson.account && typeof tokJson.account === 'object'
        ? (tokJson.account as Record<string, unknown>)
        : null;
    const accountLabel =
      opts.accountLabel?.trim() ||
      (typeof tokJson.email === 'string' && tokJson.email.trim()) ||
      (typeof tokJson.account_email === 'string' && tokJson.account_email.trim()) ||
      (accountObj && typeof accountObj.email_address === 'string' && accountObj.email_address.trim()) ||
      (typeof tokJson.id_token === 'string' ? decodeJwtLabel(tokJson.id_token) : null) ||
      decodeJwtLabel(accessToken) ||
      `${tpl.displayName} Account`;

    const idToken = typeof tokJson.id_token === 'string' ? tokJson.id_token : null;
    const chatgptAccountId =
      extractChatGptAccountIdFromToken(accessToken) ||
      extractChatGptAccountIdFromToken(idToken) ||
      (typeof tokJson.account_id === 'string' && tokJson.account_id.trim() ? tokJson.account_id.trim() : null);
    const planType =
      extractChatGptPlanFromToken(accessToken) ||
      extractChatGptPlanFromToken(idToken) ||
      (typeof tokJson.plan_type === 'string' ? formatPlanTypeLabel(tokJson.plan_type) : null);

    // Re-auth of same provider + label updates existing row in-place; different label pools as sibling account
    const existingSameLabel = this.db.db
      .prepare('SELECT id FROM model_oauth_accounts WHERE provider_id = ? AND LOWER(account_label) = LOWER(?) LIMIT 1')
      .get(providerId, accountLabel) as { id: string } | undefined;
    const accountId = existingSameLabel ? existingSameLabel.id : `moauth_${uuid().slice(0, 16)}`;
    const now = Date.now();
    const accessTokenEnc = encryptBlobJson(this.db.dataDir, accessToken);
    const refreshTokenEnc = refreshToken ? encryptBlobJson(this.db.dataDir, refreshToken) : null;

    const autoCreateProfiles = Number(sessionRow.auto_create_profiles ?? 1) !== 0;
    const requestedModels =
      Array.isArray(opts.models) && opts.models.length > 0
        ? opts.models.map((m) => m.trim()).filter(Boolean)
        : [...tpl.suggestedModels];

    const tx = this.db.db.transaction(() => {
      // Mark siblings inactive so the newly connected account becomes active
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ? AND id != ?')
        .run(providerId, accountId);

      if (existingSameLabel) {
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET oauth_provider_id = ?, account_label = ?, auth_mode = ?, client_id = ?,
                 client_secret_enc = COALESCE(?, client_secret_enc), token_url = ?, scopes_json = ?,
                 access_token_enc = ?, refresh_token_enc = COALESCE(?, refresh_token_enc),
                 exchange_token_enc = COALESCE(?, exchange_token_enc), expires_at_ms = ?,
                 plan_type = COALESCE(?, plan_type), chatgpt_account_id = COALESCE(?, chatgpt_account_id),
                 is_active = 1, status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            oauthProviderId,
            accountLabel,
            authMode,
            clientId,
            clientSecretEnc,
            tokenUrl,
            JSON.stringify(scopes),
            accessTokenEnc,
            refreshTokenEnc,
            exchangeTokenEnc,
            expiresAtMs,
            planType,
            chatgptAccountId,
            now,
            accountId,
          );
      } else {
        this.db.db
          .prepare(
            `INSERT INTO model_oauth_accounts (
              id, provider_id, oauth_provider_id, account_label, auth_mode, client_id, client_secret_enc,
              token_url, scopes_json, access_token_enc, refresh_token_enc, exchange_token_enc,
              expires_at_ms, plan_type, chatgpt_account_id, is_active, policy_json, status, last_error,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', 'connected', NULL, ?, ?)`,
          )
          .run(
            accountId,
            providerId,
            oauthProviderId,
            accountLabel,
            authMode,
            clientId,
            clientSecretEnc,
            tokenUrl,
            JSON.stringify(scopes),
            accessTokenEnc,
            refreshTokenEnc,
            exchangeTokenEnc,
            expiresAtMs,
            planType,
            chatgptAccountId,
            now,
            now,
          );
      }

      const profilesCreated: ModelProfile[] = [];
      this.db.mutateModelConfig((cfg) => {
        const nextProvider: ModelProvider = {
          id: providerId,
          name: providerName,
          apiFormat,
          baseUrl: effectiveBaseUrl,
          authType: 'oauth',
          oauthProviderId,
          oauthAccountId: accountId,
          accountLabel,
          oauthStatus: 'connected',
          ...(planType ? { planType } : {}),
          ...(expiresAtMs !== null ? { oauthExpiresAtMs: expiresAtMs } : {}),
        };

        const existingIdx = cfg.providers.findIndex((p) => p.id === providerId);
        if (existingIdx >= 0) {
          cfg.providers[existingIdx] = { ...cfg.providers[existingIdx]!, ...nextProvider };
        } else {
          cfg.providers.push(nextProvider);
        }

        if (autoCreateProfiles && requestedModels.length > 0) {
          const existingProfileIds = new Set(cfg.profiles.map((p) => p.id));
          for (const modelName of requestedModels) {
            const exists = cfg.profiles.find((p) => p.providerId === providerId && p.model === modelName);
            if (!exists) {
              const id = makeUniqueProfileId(oauthProviderId, modelName, existingProfileIds);
              const inferredEfforts = resolveModelCapabilities(modelName).efforts;
              const ctx = inferModelContextWindow(modelName);
              const prof: ModelProfile = {
                id,
                name: `${providerName} · ${modelName}`,
                providerId,
                model: modelName,
                efforts: (inferredEfforts.length > 0
                  ? ['default', ...inferredEfforts]
                  : ['default', 'low', 'medium', 'high']) as EffortLevel[],
                contextWindowTokens: ctx,
                summaryThresholdTokens:
                  summaryThresholdFor(ctx, { apiFormat, model: modelName }) || Math.round(ctx * 0.75),
              };
              cfg.profiles.push(prof);
              profilesCreated.push(prof);
            }
          }
        }

        // Preserve existing defaultRoute unless none exists
        if (!cfg.defaultRoute && (profilesCreated.length > 0 || cfg.profiles.some((p) => p.providerId === providerId))) {
          const first = profilesCreated[0] ?? cfg.profiles.find((p) => p.providerId === providerId);
          if (first) {
            cfg.defaultRoute = {
              profileId: first.id,
              effort: 'default',
              fallbacks: [],
            };
          }
        }

        return { config: cfg };
      });

      this.db.db
        .prepare(
          `UPDATE model_oauth_sessions
           SET status = 'completed',
               account_id = ?,
               error = NULL,
               code_verifier = NULL,
               client_secret_enc = NULL,
               device_code = NULL,
               updated_at_ms = ?
           WHERE session_id = ?`,
        )
        .run(accountId, now, sessionId);

      return profilesCreated;
    });

    const profilesCreated = tx();
    const account = this.getAccountSummary(accountId)!;
    if (this.onAccountConnected) {
      try {
        await Promise.race([
          Promise.resolve(this.onAccountConnected({ accountId, providerId, oauthProviderId })),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 6_000);
            t.unref?.();
          }),
        ]);
      } catch {
        // non-fatal: model sync / quota fetch must never fail OAuth completion
      }
    }
    return { providerId, account, profilesCreated };
  }

  async resolveAccessToken(accountId: string, opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth account not found: ${accountId}`);
    }

    const oauthProviderId = String(row.oauth_provider_id);
    const expiresAtMs = row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null;
    const needsRefresh =
      opts.forceRefresh === true ||
      (expiresAtMs !== null && expiresAtMs - Date.now() < REFRESH_MARGIN_MS);

    if (!needsRefresh) {
      if (oauthProviderId === 'github-copilot' && row.exchange_token_enc) {
        const runtimeTok = decryptBlobJson(this.db.dataDir, String(row.exchange_token_enc));
        if (runtimeTok) return runtimeTok;
      }
      const accessTok = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
      if (accessTok) return accessTok;
    }

    // Serialize concurrent refreshes per oauthAccountId
    const inFlight = this.refreshLocks.get(accountId);
    if (inFlight) {
      return inFlight;
    }

    const refreshPromise = this.performRefresh(accountId, opts.forceRefresh === true).finally(() => {
      if (this.refreshLocks.get(accountId) === refreshPromise) {
        this.refreshLocks.delete(accountId);
      }
    });
    this.refreshLocks.set(accountId, refreshPromise);
    return refreshPromise;
  }

  private async performRefresh(accountId: string, forceRefresh: boolean): Promise<string> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth account not found: ${accountId}`);
    }

    const oauthProviderId = String(row.oauth_provider_id);
    const tpl = this.getTemplate(oauthProviderId);
    const expiresAtMs = row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null;

    if (!forceRefresh && expiresAtMs !== null && expiresAtMs - Date.now() >= REFRESH_MARGIN_MS) {
      if (oauthProviderId === 'github-copilot' && row.exchange_token_enc) {
        const ex = decryptBlobJson(this.db.dataDir, String(row.exchange_token_enc));
        if (ex) return ex;
      }
      const ac = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
      if (ac) return ac;
    }

    try {
      // Magpie / OpenCode plugins manage token renewal inside their own loader/client.auth.set hooks.
      if (oauthProviderId.startsWith('magpie:')) {
        const curToken = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
        if (!curToken) throw badRequest('Magpie plugin auth token is missing; please sign in again');
        return curToken;
      }

      // Cursor session JWTs cannot be silently refreshed; validate expiry and refresh identity/plan metadata.
      if (oauthProviderId === 'cursor') {
        const curToken = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
        if (!curToken) throw badRequest('Cursor 登录已过期，请点击 Cursor 重新授权');
        const jwtExp = decodeJwtExpiryMs(curToken) ?? expiresAtMs;
        if (jwtExp !== null && jwtExp <= Date.now()) {
          throw badRequest('Cursor 登录已过期，请点击 Cursor 重新授权');
        }
        const identity = await fetchCursorAccountIdentity(curToken, this.fetchImpl).catch(
          () => ({} as { email?: string; plan?: string }),
        );
        const now = Date.now();
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET plan_type = COALESCE(?, plan_type),
                 account_label = COALESCE(?, account_label),
                 expires_at_ms = COALESCE(?, expires_at_ms),
                 status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(identity.plan ?? null, identity.email ?? null, jwtExp ?? null, now, accountId);
        return curToken;
      }

      // Copilot runtime token exchange using long-lived GitHub OAuth token
      if (oauthProviderId === 'github-copilot' && tpl.exchangeUrl) {
        const githubToken = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
        if (!githubToken) throw badRequest('missing GitHub access token for Copilot account');
        const exchanged = await this.exchangeCopilotRuntimeToken(tpl.exchangeUrl, githubToken);
        const now = Date.now();
        const exchangeEnc = encryptBlobJson(this.db.dataDir, exchanged.token);
        this.persistRefreshedTokens(accountId, {
          exchangeTokenEnc: exchangeEnc,
          expiresAtMs: exchanged.expiresAtMs,
          now,
        });
        return exchanged.token;
      }

      const refreshToken = decryptBlobJson(this.db.dataDir, row.refresh_token_enc as string | null);
      if (!refreshToken) {
        throw badRequest('OAuth account has no refresh_token');
      }

      const tokenUrl = String(row.token_url);
      const clientId = row.client_id ? String(row.client_id) : '';
      const clientSecret = decryptBlobJson(this.db.dataDir, row.client_secret_enc as string | null);

      let resp: Response;
      if (tpl.usesJsonTokenExchange) {
        const jsonBody: Record<string, unknown> = {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          ...(clientId ? { client_id: clientId } : {}),
          ...(clientSecret ? { client_secret: clientSecret } : {}),
        };
        resp = await fetchWithTransientRetry(
          this.fetchImpl,
          tokenUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...(oauthProviderId === 'anthropic-claude' ? { 'anthropic-beta': 'oauth-2025-04-20' } : {}),
            },
            body: JSON.stringify(jsonBody),
          },
          { delaysMs: [350, 1000], retryOn5xx: true },
        );
      } else {
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        });
        if (clientId) form.set('client_id', clientId);
        if (clientSecret) form.set('client_secret', clientSecret);
        resp = await fetchWithTransientRetry(
          this.fetchImpl,
          tokenUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: form.toString(),
          },
          { delaysMs: [350, 1000], retryOn5xx: true },
        );
      }

      if (!resp.ok) {
        const errTxt = await resp.text();
        if (resp.status >= 500 || resp.status === 429) {
          throw new OAuthTransientError(
            `OAuth token refresh temporary failure (${resp.status}): ${errTxt.slice(0, 200)}`,
            resp.status,
          );
        }
        throw badRequest(`OAuth token refresh failed (${resp.status}): ${errTxt.slice(0, 200)}`);
      }
      const tokJson = await parseTokenResponse(resp);
      const nextAccess = typeof tokJson.access_token === 'string' ? tokJson.access_token.trim() : '';
      if (!nextAccess) {
        throw badRequest('OAuth refresh response missing access_token');
      }
      const nextRefresh =
        typeof tokJson.refresh_token === 'string' && tokJson.refresh_token.trim()
          ? tokJson.refresh_token.trim()
          : refreshToken;
      const nextExpiresAtMs =
        typeof tokJson.expires_in === 'number' && Number.isFinite(tokJson.expires_in)
          ? Date.now() + tokJson.expires_in * 1000
          : expiresAtMs;

      const now = Date.now();
      this.persistRefreshedTokens(accountId, {
        accessTokenEnc: encryptBlobJson(this.db.dataDir, nextAccess),
        refreshTokenEnc: encryptBlobJson(this.db.dataDir, nextRefresh),
        expiresAtMs: nextExpiresAtMs,
        now,
      });
      return nextAccess;
    } catch (err) {
      const msg = sanitizeOAuthErrorMessage(err);
      const isTransient = err instanceof OAuthTransientError || isTransientNetworkError(err);
      if (isTransient) {
        throw err instanceof OAuthTransientError ? err : new OAuthTransientError(msg, null);
      }
      this.markAccountStatus(accountId, 'expired', msg);
      throw err;
    }
  }

  private persistRefreshedTokens(
    accountId: string,
    patch: {
      accessTokenEnc?: string;
      refreshTokenEnc?: string;
      exchangeTokenEnc?: string;
      expiresAtMs: number | null;
      now: number;
    },
  ): void {
    const tx = this.db.db.transaction(() => {
      const cur = this.db.db
        .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
        .get(accountId) as Record<string, unknown> | undefined;
      if (!cur) return;

      this.db.db
        .prepare(
          `UPDATE model_oauth_accounts
           SET access_token_enc = ?, refresh_token_enc = ?, exchange_token_enc = ?,
               expires_at_ms = ?, status = 'connected', last_error = NULL, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          patch.accessTokenEnc ?? String(cur.access_token_enc),
          patch.refreshTokenEnc ?? (cur.refresh_token_enc ? String(cur.refresh_token_enc) : null),
          patch.exchangeTokenEnc ?? (cur.exchange_token_enc ? String(cur.exchange_token_enc) : null),
          patch.expiresAtMs,
          patch.now,
          accountId,
        );

      this.db.mutateModelConfig((cfg) => {
        let touched = false;
        for (const p of cfg.providers) {
          if (p.oauthAccountId === accountId) {
            p.oauthStatus = 'connected';
            if (patch.expiresAtMs !== null) {
              p.oauthExpiresAtMs = patch.expiresAtMs;
            }
            touched = true;
          }
        }
        return { config: cfg, ...(touched ? {} : {}) };
      });
    });
    tx();
  }

  private markAccountStatus(accountId: string, status: ModelOAuthStatus, lastError: string): void {
    const safeError = sanitizeOAuthErrorMessage(lastError).slice(0, 500);
    const tx = this.db.db.transaction(() => {
      const now = Date.now();
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET status = ?, last_error = ?, updated_at_ms = ? WHERE id = ?')
        .run(status, safeError, now, accountId);

      this.db.mutateModelConfig((cfg) => {
        for (const p of cfg.providers) {
          if (p.oauthAccountId === accountId) {
            p.oauthStatus = status;
          }
        }
        return { config: cfg };
      });
    });
    tx();
  }

  async refreshAccount(accountId: string): Promise<OAuthAccountSummary> {
    await this.resolveAccessToken(accountId, { forceRefresh: true });
    const summary = this.getAccountSummary(accountId);
    if (!summary) throw notFound(`OAuth account not found: ${accountId}`);
    return summary;
  }

  async resolveAccessTokenWithMeta(
    accountId: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<{
    token: string;
    oauthProviderId: string;
    providerId: string;
    chatgptAccountId: string | null;
    accountLabel: string;
  }> {
    const token = await this.resolveAccessToken(accountId, opts);
    const row = this.db.db
      .prepare('SELECT oauth_provider_id, provider_id, chatgpt_account_id, account_label FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    const storedAcctId =
      typeof row.chatgpt_account_id === 'string' && row.chatgpt_account_id.trim()
        ? row.chatgpt_account_id.trim()
        : null;
    const derivedAcctId =
      storedAcctId ||
      (String(row.oauth_provider_id) === 'openai-codex' ? extractChatGptAccountIdFromToken(token) : null);
    return {
      token,
      oauthProviderId: String(row.oauth_provider_id),
      providerId: String(row.provider_id),
      chatgptAccountId: derivedAcctId,
      accountLabel: String(row.account_label ?? ''),
    };
  }

  getRawGitHubTokenForAccount(accountId: string): string | null {
    const row = this.db.db
      .prepare('SELECT access_token_enc FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as { access_token_enc?: string } | undefined;
    if (!row?.access_token_enc) return null;
    return decryptBlobJson(this.db.dataDir, row.access_token_enc);
  }

  activateAccount(accountId: string): OAuthAccountSummary {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    const providerId = String(row.provider_id);
    const now = Date.now();
    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ?')
        .run(providerId);
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 1, updated_at_ms = ? WHERE id = ?')
        .run(now, accountId);

      const summary = this.mapAccountSummary({ ...row, is_active: 1, updated_at_ms: now });
      this.db.mutateModelConfig((cfg) => {
        for (const p of cfg.providers) {
          if (p.id === providerId) {
            p.oauthAccountId = accountId;
            p.accountLabel = summary.accountLabel;
            if (summary.planType) p.planType = summary.planType;
            p.oauthStatus = summary.status === 'connected' || summary.status === 'expiring' ? 'connected' : summary.status;
            if (summary.expiresAtMs !== null && summary.expiresAtMs !== undefined) {
              p.oauthExpiresAtMs = summary.expiresAtMs;
            }
          }
        }
        return { config: cfg };
      });
      return summary;
    });
    return tx();
  }

  updateAccountPolicy(accountId: string, policyPatch: Record<string, unknown>): OAuthAccountSummary {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    let curPolicy: Record<string, unknown> = {};
    try {
      curPolicy = JSON.parse(String(row.policy_json ?? '{}')) as Record<string, unknown>;
    } catch {
      curPolicy = {};
    }
    const merged: Record<string, unknown> = { ...curPolicy };
    for (const [k, v] of Object.entries(policyPatch)) {
      if (typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number' || v === null) {
        merged[k] = v;
      }
    }
    const now = Date.now();
    this.db.db
      .prepare('UPDATE model_oauth_accounts SET policy_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(merged), now, accountId);
    const updated = this.getAccountSummary(accountId);
    if (!updated) throw notFound(`OAuth account not found: ${accountId}`);
    return updated;
  }

  exportAccountPayload(accountId: string): Record<string, unknown> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    const accessToken = decryptBlobJson(this.db.dataDir, row.access_token_enc as string | null);
    const refreshToken = decryptBlobJson(this.db.dataDir, row.refresh_token_enc as string | null);
    let scopes: string[] = [];
    let policy: Record<string, unknown> = {};
    try {
      scopes = JSON.parse(String(row.scopes_json ?? '[]')) as string[];
    } catch {
      scopes = [];
    }
    try {
      policy = JSON.parse(String(row.policy_json ?? '{}')) as Record<string, unknown>;
    } catch {
      policy = {};
    }
    return {
      format: 'rokbot-oauth-account-v1',
      exportedAt: new Date().toISOString(),
      oauthProviderId: String(row.oauth_provider_id),
      providerId: String(row.provider_id),
      accountLabel: String(row.account_label),
      planType: typeof row.plan_type === 'string' ? row.plan_type : null,
      chatgptAccountId: typeof row.chatgpt_account_id === 'string' ? row.chatgpt_account_id : null,
      authMode: String(row.auth_mode ?? 'pkce'),
      clientId: row.client_id ? String(row.client_id) : null,
      tokenUrl: String(row.token_url),
      scopes,
      accessToken,
      refreshToken,
      expiresAtMs: row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null,
      policy,
    };
  }

  importAccountPayload(
    payload: Record<string, unknown>,
    _adminUserId: string,
  ): { account: OAuthAccountSummary; providerId: string } {
    // Support both rokbot-oauth-account-v1 and Codex CLI auth.json format
    const tokensObj =
      payload.tokens && typeof payload.tokens === 'object' && !Array.isArray(payload.tokens)
        ? (payload.tokens as Record<string, unknown>)
        : null;

    let oauthProviderId = typeof payload.oauthProviderId === 'string' ? payload.oauthProviderId.trim() : '';
    let accessToken = '';
    let refreshToken: string | null = null;
    let idToken: string | null = null;
    let accountLabel = typeof payload.accountLabel === 'string' ? payload.accountLabel.trim() : '';
    let chatgptAccountId =
      typeof payload.chatgptAccountId === 'string' && payload.chatgptAccountId.trim()
        ? payload.chatgptAccountId.trim()
        : null;
    let planType = typeof payload.planType === 'string' && payload.planType.trim() ? payload.planType.trim() : null;
    let expiresAtMs: number | null =
      typeof payload.expiresAtMs === 'number' && Number.isFinite(payload.expiresAtMs) ? payload.expiresAtMs : null;

    if (tokensObj && typeof tokensObj.access_token === 'string') {
      oauthProviderId = oauthProviderId || 'openai-codex';
      accessToken = tokensObj.access_token.trim();
      refreshToken = typeof tokensObj.refresh_token === 'string' && tokensObj.refresh_token.trim()
        ? tokensObj.refresh_token.trim()
        : null;
      idToken = typeof tokensObj.id_token === 'string' ? tokensObj.id_token.trim() : null;
      if (typeof tokensObj.account_id === 'string' && tokensObj.account_id.trim()) {
        chatgptAccountId = tokensObj.account_id.trim();
      }
    } else {
      accessToken =
        (typeof payload.accessToken === 'string' && payload.accessToken.trim()) ||
        (typeof payload.access_token === 'string' && payload.access_token.trim()) ||
        '';
      refreshToken =
        (typeof payload.refreshToken === 'string' && payload.refreshToken.trim()) ||
        (typeof payload.refresh_token === 'string' && payload.refresh_token.trim()) ||
        null;
      idToken = typeof payload.id_token === 'string' ? payload.id_token.trim() : null;
    }

    if (!oauthProviderId) oauthProviderId = 'openai-codex';
    if (!accessToken) throw badRequest('Imported account JSON is missing accessToken');

    const tpl = this.getTemplate(oauthProviderId);
    const providerId =
      typeof payload.providerId === 'string' && payload.providerId.trim()
        ? payload.providerId.trim()
        : `prov-oauth-${oauthProviderId}`;
    const providerName = tpl.displayName;
    if (!chatgptAccountId) {
      chatgptAccountId =
        extractChatGptAccountIdFromToken(accessToken) || extractChatGptAccountIdFromToken(idToken);
    }
    if (!planType) {
      planType = extractChatGptPlanFromToken(accessToken) || extractChatGptPlanFromToken(idToken);
    }
    if (!accountLabel) {
      accountLabel =
        (idToken ? decodeJwtLabel(idToken) : null) ||
        decodeJwtLabel(accessToken) ||
        `${tpl.displayName} Imported`;
    }

    const scopes = Array.isArray(payload.scopes)
      ? payload.scopes.map(String)
      : [...tpl.defaultScopes];
    const policy =
      payload.policy && typeof payload.policy === 'object' && !Array.isArray(payload.policy)
        ? (payload.policy as Record<string, unknown>)
        : {};
    const tokenUrl =
      typeof payload.tokenUrl === 'string' && payload.tokenUrl.trim() ? payload.tokenUrl.trim() : tpl.tokenUrl;
    const clientId =
      typeof payload.clientId === 'string' && payload.clientId.trim()
        ? payload.clientId.trim()
        : tpl.defaultClientId ?? null;
    const authMode = payload.authMode === 'device' || payload.authMode === 'token' ? payload.authMode : 'pkce';

    const existingSame = this.db.db
      .prepare('SELECT id FROM model_oauth_accounts WHERE provider_id = ? AND LOWER(account_label) = LOWER(?) LIMIT 1')
      .get(providerId, accountLabel) as { id: string } | undefined;
    const accountId = existingSame ? existingSame.id : `moauth_${uuid().slice(0, 16)}`;
    const now = Date.now();
    const accessTokenEnc = encryptBlobJson(this.db.dataDir, accessToken);
    const refreshTokenEnc = refreshToken ? encryptBlobJson(this.db.dataDir, refreshToken) : null;

    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ? AND id != ?')
        .run(providerId, accountId);
      if (existingSame) {
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET oauth_provider_id = ?, account_label = ?, auth_mode = ?, client_id = ?,
                 token_url = ?, scopes_json = ?, access_token_enc = ?,
                 refresh_token_enc = COALESCE(?, refresh_token_enc), expires_at_ms = ?,
                 plan_type = COALESCE(?, plan_type), chatgpt_account_id = COALESCE(?, chatgpt_account_id),
                 policy_json = ?, is_active = 1, status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            oauthProviderId,
            accountLabel,
            authMode,
            clientId,
            tokenUrl,
            JSON.stringify(scopes),
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            chatgptAccountId,
            JSON.stringify(policy),
            now,
            accountId,
          );
      } else {
        this.db.db
          .prepare(
            `INSERT INTO model_oauth_accounts (
              id, provider_id, oauth_provider_id, account_label, auth_mode, client_id, client_secret_enc,
              token_url, scopes_json, access_token_enc, refresh_token_enc, exchange_token_enc,
              expires_at_ms, plan_type, chatgpt_account_id, is_active, policy_json, status, last_error,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, 'connected', NULL, ?, ?)`,
          )
          .run(
            accountId,
            providerId,
            oauthProviderId,
            accountLabel,
            authMode,
            clientId,
            tokenUrl,
            JSON.stringify(scopes),
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            chatgptAccountId,
            JSON.stringify(policy),
            now,
            now,
          );
      }

      this.db.mutateModelConfig((cfg) => {
        const nextProvider: ModelProvider = {
          id: providerId,
          name: providerName,
          apiFormat: tpl.apiFormat,
          baseUrl: tpl.defaultBaseUrl ?? 'https://api.openai.com/v1',
          authType: 'oauth',
          oauthProviderId,
          oauthAccountId: accountId,
          accountLabel,
          oauthStatus: 'connected',
          ...(planType ? { planType } : {}),
          ...(expiresAtMs !== null ? { oauthExpiresAtMs: expiresAtMs } : {}),
        };
        const idx = cfg.providers.findIndex((p) => p.id === providerId);
        if (idx >= 0) {
          cfg.providers[idx] = { ...cfg.providers[idx]!, ...nextProvider };
        } else {
          cfg.providers.push(nextProvider);
        }
        return { config: cfg };
      });
    });
    tx();
    const account = this.getAccountSummary(accountId)!;
    return { account, providerId };
  }

  upsertExternalPluginAccount(input: {
    oauthProviderId: string;
    providerDisplayName: string;
    providerBaseUrl: string;
    apiFormat: 'openai' | 'openai-responses' | 'anthropic';
    accessToken: string;
    refreshToken?: string;
    expiresAtMs?: number;
    accountEmail?: string;
    planType?: string;
    defaultModels?: string[];
  }): { account: OAuthAccountSummary; providerId: string } {
    const oauthProviderId = input.oauthProviderId.trim();
    if (!oauthProviderId) throw badRequest('oauthProviderId is required');
    const accessToken = input.accessToken.trim() || 'magpie-plugin-session';
    const safeSlug = oauthProviderId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'plugin';
    const providerId = `prov-${safeSlug}`;
    const accountLabel = (input.accountEmail || '').trim() || `${input.providerDisplayName} Account`;
    const planType = (input.planType || '').trim() || null;
    const expiresAtMs =
      typeof input.expiresAtMs === 'number' && Number.isFinite(input.expiresAtMs) && input.expiresAtMs > 0
        ? input.expiresAtMs
        : null;
    const refreshToken = input.refreshToken && input.refreshToken.trim() ? input.refreshToken.trim() : null;
    const baseUrl = input.providerBaseUrl.trim() || 'https://magpie-plugin.local/v1';

    const existingSame = this.db.db
      .prepare('SELECT id FROM model_oauth_accounts WHERE provider_id = ? AND LOWER(account_label) = LOWER(?) LIMIT 1')
      .get(providerId, accountLabel) as { id: string } | undefined;
    const accountId = existingSame ? existingSame.id : `moauth_${uuid().slice(0, 16)}`;
    const now = Date.now();
    const accessTokenEnc = encryptBlobJson(this.db.dataDir, accessToken);
    const refreshTokenEnc = refreshToken ? encryptBlobJson(this.db.dataDir, refreshToken) : null;

    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ? AND id != ?')
        .run(providerId, accountId);

      if (existingSame) {
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET oauth_provider_id = ?, account_label = ?, auth_mode = 'token', client_id = NULL,
                 token_url = ?, scopes_json = '[]', access_token_enc = ?,
                 refresh_token_enc = COALESCE(?, refresh_token_enc), expires_at_ms = ?,
                 plan_type = COALESCE(?, plan_type),
                 is_active = 1, status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            oauthProviderId,
            accountLabel,
            baseUrl,
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            now,
            accountId,
          );
      } else {
        this.db.db
          .prepare(
            `INSERT INTO model_oauth_accounts (
              id, provider_id, oauth_provider_id, account_label, auth_mode, client_id, client_secret_enc,
              token_url, scopes_json, access_token_enc, refresh_token_enc, exchange_token_enc,
              expires_at_ms, plan_type, chatgpt_account_id, is_active, policy_json, status, last_error,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, 'token', NULL, NULL, ?, '[]', ?, ?, NULL, ?, ?, NULL, 1, '{}', 'connected', NULL, ?, ?)`,
          )
          .run(
            accountId,
            providerId,
            oauthProviderId,
            accountLabel,
            baseUrl,
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            now,
            now,
          );
      }

      this.db.mutateModelConfig((cfg) => {
        const nextProvider: ModelProvider = {
          id: providerId,
          name: input.providerDisplayName,
          apiFormat: input.apiFormat,
          baseUrl,
          authType: 'oauth',
          oauthProviderId,
          oauthAccountId: accountId,
          accountLabel,
          oauthStatus: 'connected',
          ...(planType ? { planType } : {}),
          ...(expiresAtMs !== null ? { oauthExpiresAtMs: expiresAtMs } : {}),
        };
        const idx = cfg.providers.findIndex((p) => p.id === providerId);
        if (idx >= 0) {
          cfg.providers[idx] = { ...cfg.providers[idx]!, ...nextProvider };
        } else {
          cfg.providers.push(nextProvider);
        }

        // Seed default models only if provider has no profiles yet
        const hasProfiles = cfg.profiles.some((p) => p.providerId === providerId);
        if (!hasProfiles && Array.isArray(input.defaultModels) && input.defaultModels.length > 0) {
          const usedIds = new Set(cfg.profiles.map((p) => p.id));
          for (const modelId of input.defaultModels.slice(0, 6)) {
            const trimmed = modelId.trim();
            if (!trimmed) continue;
            const mSlug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'model';
            let candId = `prof-${safeSlug.slice(0, 12)}-${mSlug}`;
            let n = 2;
            while (usedIds.has(candId)) {
              candId = `prof-${safeSlug.slice(0, 12)}-${mSlug}-${n++}`;
            }
            usedIds.add(candId);
            const inferredEfforts = resolveModelCapabilities(trimmed).efforts;
            const ctx = inferModelContextWindow(trimmed);
            cfg.profiles.push({
              id: candId,
              name: `${input.providerDisplayName} · ${trimmed}`,
              providerId,
              model: trimmed,
              efforts: (inferredEfforts.length > 0
                ? ['default', ...inferredEfforts]
                : ['default', 'low', 'medium', 'high']) as EffortLevel[],
              contextWindowTokens: ctx,
              summaryThresholdTokens:
                summaryThresholdFor(ctx, { apiFormat: input.apiFormat, model: trimmed }) || Math.round(ctx * 0.75),
            });
          }
        }
        return { config: cfg };
      });
    });
    tx();

    const account = this.getAccountSummary(accountId)!;
    return { account, providerId };
  }

  deleteAccount(accountId: string, removeProvider = false): { ok: true; id: string } {
    const existing = this.db.db
      .prepare('SELECT id, provider_id FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as { id: string; provider_id: string } | undefined;
    if (!existing) {
      throw notFound(`OAuth account not found: ${accountId}`);
    }

    const tx = this.db.db.transaction(() => {
      this.db.db.prepare('DELETE FROM model_oauth_accounts WHERE id = ?').run(accountId);
      const sibling = this.db.db
        .prepare(
          'SELECT * FROM model_oauth_accounts WHERE provider_id = ? ORDER BY is_active DESC, updated_at_ms DESC LIMIT 1',
        )
        .get(existing.provider_id) as Record<string, unknown> | undefined;

      if (sibling) {
        const sibId = String(sibling.id);
        this.db.db.prepare('UPDATE model_oauth_accounts SET is_active = 1 WHERE id = ?').run(sibId);
        const sibSummary = this.mapAccountSummary({ ...sibling, is_active: 1 });
        this.db.mutateModelConfig((cfg) => {
          for (const p of cfg.providers) {
            if (p.id === existing.provider_id) {
              p.oauthAccountId = sibId;
              p.accountLabel = sibSummary.accountLabel;
              if (sibSummary.planType) p.planType = sibSummary.planType;
              p.oauthStatus =
                sibSummary.status === 'connected' || sibSummary.status === 'expiring'
                  ? 'connected'
                  : sibSummary.status;
              if (sibSummary.expiresAtMs !== null && sibSummary.expiresAtMs !== undefined) {
                p.oauthExpiresAtMs = sibSummary.expiresAtMs;
              }
            }
          }
          return { config: cfg };
        });
        return;
      }

      this.db.mutateModelConfig((cfg) => {
        if (removeProvider) {
          const remainingProviders = cfg.providers.filter((p) => p.oauthAccountId !== accountId);
          if (remainingProviders.length > 0) {
            const removedIds = new Set(
              cfg.providers.filter((p) => p.oauthAccountId === accountId).map((p) => p.id),
            );
            const remainingProfiles = cfg.profiles.filter((pr) => !removedIds.has(pr.providerId));
            if (remainingProfiles.length > 0) {
              cfg.providers = remainingProviders;
              cfg.profiles = remainingProfiles;
              const validProfileIds = new Set(remainingProfiles.map((p) => p.id));
              if (cfg.defaultRoute && !validProfileIds.has(cfg.defaultRoute.profileId)) {
                cfg.defaultRoute = {
                  profileId: remainingProfiles[0]!.id,
                  effort: 'default',
                  fallbacks: [],
                };
              }
              return { config: cfg };
            }
          }
        }
        for (const p of cfg.providers) {
          if (p.oauthAccountId === accountId) {
            p.oauthStatus = 'expired';
          }
        }
        return { config: cfg };
      });
    });
    tx();
    return { ok: true, id: accountId };
  }

  syncMissingAccountsInModelConfig(): void {
    const existingRows = this.db.db
      .prepare('SELECT id, status FROM model_oauth_accounts')
      .all() as Array<{ id: string; status: string }>;
    const statusById = new Map(existingRows.map((r) => [r.id, r.status]));

    this.db.mutateModelConfig((cfg) => {
      for (const p of cfg.providers) {
        if (p.authType === 'oauth') {
          const acctStatus = p.oauthAccountId ? statusById.get(p.oauthAccountId) : undefined;
          if (!acctStatus) {
            p.oauthStatus = 'expired';
          } else if (acctStatus === 'connected' || acctStatus === 'expired' || acctStatus === 'error') {
            p.oauthStatus = acctStatus;
          }
        }
      }
      return { config: cfg };
    });
  }

  private pruneExpiredSessions(): void {
    const now = Date.now();
    // Scrub any residual PKCE verifier / secret material from finished sessions
    this.db.db
      .prepare(
        "UPDATE model_oauth_sessions SET code_verifier = NULL, client_secret_enc = NULL, device_code = NULL WHERE status IN ('completed', 'failed', 'expired') AND (code_verifier IS NOT NULL OR client_secret_enc IS NOT NULL OR device_code IS NOT NULL)",
      )
      .run();
    this.db.db
      .prepare("DELETE FROM model_oauth_sessions WHERE expires_at_ms < ? AND status != 'completed'")
      .run(now - 60_000);
    this.db.db
      .prepare("DELETE FROM model_oauth_sessions WHERE status = 'completed' AND updated_at_ms < ?")
      .run(now - SESSION_TTL_MS);
  }

  private mapAccountSummary(r: Record<string, unknown>): OAuthAccountSummary {
    const scopes = (() => {
      try {
        return JSON.parse(String(r.scopes_json ?? '[]')) as string[];
      } catch {
        return [];
      }
    })();
    const expiresAtMs =
      r.expires_at_ms !== null && r.expires_at_ms !== undefined ? Number(r.expires_at_ms) : null;
    const rawStatus = String(r.status ?? 'connected');
    let status: OAuthAccountSummary['status'] =
      rawStatus === 'expiring' || rawStatus === 'expired' || rawStatus === 'error'
        ? rawStatus
        : 'connected';
    if ((status === 'connected' || status === 'expiring') && expiresAtMs !== null && expiresAtMs <= Date.now()) {
      status = 'expired';
    }
    const rawMode = String(r.auth_mode ?? 'pkce');
    const authMode: OAuthAccountSummary['authMode'] =
      rawMode === 'device' || rawMode === 'token' ? rawMode : 'pkce';

    const policy = (() => {
      try {
        const p = JSON.parse(String(r.policy_json ?? '{}')) as unknown;
        return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    })();

    return {
      id: String(r.id),
      providerId: String(r.provider_id),
      oauthProviderId: String(r.oauth_provider_id),
      accountLabel: String(r.account_label),
      authMode,
      clientId: r.client_id ? String(r.client_id) : null,
      scopes,
      status,
      expiresAtMs,
      lastError: r.last_error ? sanitizeOAuthErrorMessage(String(r.last_error)) : null,
      planType: typeof r.plan_type === 'string' && r.plan_type ? r.plan_type : null,
      isActive: Number(r.is_active ?? 1) !== 0,
      chatgptAccountId:
        typeof r.chatgpt_account_id === 'string' && r.chatgpt_account_id ? r.chatgpt_account_id : null,
      policy,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }
}
