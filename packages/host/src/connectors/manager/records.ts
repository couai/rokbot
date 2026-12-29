import type { ConnectorToolDef, InstalledConnector } from '@rokbot/protocol';
import { HttpError } from '../../util/http.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../../util/vault-crypto.js';

export interface ExtendedInstalledConnector extends InstalledConnector {
  config: Record<string, unknown>;
  tools: ConnectorToolDef[];
  hasAuthCredentials: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function sealSecretObject(dataDir: string, obj: Record<string, unknown>): string {
  if (Object.keys(obj).length === 0) return '{}';
  const blob = encryptVaultSecret(dataDir, JSON.stringify(obj));
  return JSON.stringify({ __sealedVault: blob });
}

export function unsealSecretObject(dataDir: string, raw: unknown): Record<string, unknown> {
  const parsed = safeJson<Record<string, unknown>>(raw, {});
  const sealed = parsed.__sealedVault as EncryptedSecretBlob | undefined;
  if (sealed && typeof sealed.cipherText === 'string' && typeof sealed.iv === 'string' && typeof sealed.authTag === 'string') {
    try {
      return safeJson<Record<string, unknown>>(decryptVaultSecret(dataDir, sealed), {});
    } catch {
      return {};
    }
  }
  return parsed;
}

export function isHttpMcp(kind: string): boolean {
  return kind === 'mcp-http' || kind === 'mcp-sse' || kind === 'mcp' || kind === 'custom';
}

export const HOST_ONLY_CONNECTOR_IDS: ReadonlySet<string> = new Set([
  'mcp-filesystem',
  'mcp-git',
  'mcp-sqlite',
  'mcp-fetch',
  'cua-driver',
]);

/** Authorization and persistence must use the same connector ID. */
export function normalizeConnectorId(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9._-]/g, '-');
}

function isHostOnlyId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  // Normalize before case folding, which can expand a single Unicode character.
  return HOST_ONLY_CONNECTOR_IDS.has(value.trim().toLowerCase()) ||
    HOST_ONLY_CONNECTOR_IDS.has(normalizeConnectorId(value).toLowerCase());
}

export function isHostOnlyConnectorMeta(meta: {
  id?: unknown;
  catalogId?: unknown;
  kind?: unknown;
  category?: unknown;
}): boolean {
  const kind = typeof meta.kind === 'string' ? meta.kind.trim().toLowerCase() : '';
  const category = typeof meta.category === 'string' ? meta.category.trim().toLowerCase() : '';
  return isHostOnlyId(meta.id) || isHostOnlyId(meta.catalogId) ||
    kind === 'stdio' || kind === 'local-mcp' || kind === 'cua' || category === 'local';
}

export function isHostOnlyConnectorRow(row: Record<string, unknown>): boolean {
  return isHostOnlyConnectorMeta({ id: row.id, catalogId: row.catalog_id, kind: row.kind, category: row.category });
}

// Custom headers can contain API keys. Accept legacy config.headers, but only
// persist them alongside the encrypted token, never in listed/exported config.
export function prepareHttpMcpAuth(
  config: Record<string, unknown>,
  input: { headers?: Record<string, string>; config?: Record<string, unknown>; auth?: Record<string, unknown> },
  current: Record<string, unknown> = {},
): Record<string, unknown> {
  const auth = { ...current, ...input.auth };
  const replacement = input.headers ?? input.config?.headers ?? input.auth?.headers;
  const values = replacement ?? config.headers ?? auth.headers;
  delete config.headers;
  if (values !== undefined) {
    if (!values || typeof values !== 'object' || Array.isArray(values) ||
        Object.values(values).some((v) => typeof v !== 'string')) {
      throw new HttpError(400, 'MCP headers must be a JSON object with string values');
    }
    auth.headers = values;
  }
  // All token aliases target Authorization. A replacement must outrank any
  // previously stored alias, while a metadata-only patch preserves credentials.
  const tokenKeys = ['bearerToken', 'accessToken', 'token', 'apiKey'];
  const newToken = tokenKeys.some((key) => Boolean(input.auth?.[key]));
  const isAuthorization = (key: string) => key.toLowerCase() === 'authorization';
  if (newToken || (replacement && Object.keys(replacement).some(isAuthorization))) {
    for (const key of tokenKeys) if (input.auth?.[key] === undefined) delete auth[key];
    if (newToken && values) {
      auth.headers = Object.fromEntries(Object.entries(values).filter(([key]) => !isAuthorization(key)));
    }
  }
  return auth;
}
