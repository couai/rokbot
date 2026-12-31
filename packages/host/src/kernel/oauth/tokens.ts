import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { badRequest } from '../../util/http.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../../util/vault-crypto.js';
import type { FetchLike } from '../providers/types.js';
import { prepareOAuthOutboundFetch, validateOAuthUrl } from './validation.js';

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

export function encryptBlobJson(dataDir: string, plaintext: string): string {
  return JSON.stringify(encryptVaultSecret(dataDir, plaintext));
}

export function decryptBlobJson(dataDir: string, raw: string | null | undefined): string | null {
  if (!raw) return null;
  const blob = JSON.parse(raw) as EncryptedSecretBlob;
  return decryptVaultSecret(dataDir, blob);
}

export function decodeJwtLabel(token: string): string | null {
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

export async function parseTokenResponse(resp: Response): Promise<Record<string, unknown>> {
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

export async function exchangeCopilotRuntimeToken(
  fetchImpl: FetchLike,
  exchangeUrl: string,
  githubAccessToken: string,
): Promise<{ token: string; expiresAtMs: number; apiBaseUrl?: string }> {
  const safeFetch = await prepareOAuthOutboundFetch(exchangeUrl, fetchImpl);
  const resp = await fetchWithTransientRetry(
    safeFetch,
    exchangeUrl,
    {
      method: 'GET',
      redirect: 'error',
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
