import type { ConnectorToolDef } from '@rokbot/protocol';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest } from '../util/http.js';
import { assertSafeEndpointUrlSync, assertSafeFetchUrl, readBoundedResponseText, type DnsLookupFn } from '../util/ssrf.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';

const DEFAULT_COMPOSIO_BASE_URL = 'https://backend.composio.dev/api/v3.1';
const GATEWAYS_SCOPE = 'connector_gateways';

interface StoredComposioConfig {
  enabled?: boolean;
  baseUrl?: string;
  sealedApiKey?: EncryptedSecretBlob;
  updatedAtMs?: number;
}

interface StoredGatewaysScope {
  composio?: StoredComposioConfig;
}

export interface ComposioPublicStatus {
  configured: boolean;
  enabled: boolean;
  baseUrl: string;
  source: 'db' | 'env' | 'none';
  apiKeyMasked?: string;
  updatedAtMs?: number;
}

export interface ComposioToolkitItem {
  slug: string;
  name: string;
  description?: string;
  logo?: string;
  categories?: string[];
  noAuth?: boolean;
}

function maskKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function normalizeBaseUrl(raw?: string): string {
  const candidate = (raw?.trim() || DEFAULT_COMPOSIO_BASE_URL).replace(/\/+$/, '');
  const parsed = assertSafeEndpointUrlSync(candidate, false);
  return parsed.toString().replace(/\/+$/, '');
}

export class ComposioGatewayManager {
  private readonly authConfigCache = new Map<string, string>();
  private onChanged?: (evt: { type: string; provider: 'composio' }) => void;

  constructor(
    private readonly db: HostDatabase,
    private readonly fetchImpl: FetchLike = globalThis.fetch as FetchLike,
    private readonly lookupFn?: DnsLookupFn,
    opts?: { onChanged?: (evt: { type: string; provider: 'composio' }) => void },
  ) {
    this.onChanged = opts?.onChanged;
  }

  setOnChanged(cb: (evt: { type: string; provider: 'composio' }) => void): void {
    this.onChanged = cb;
  }

  private readScope(): StoredGatewaysScope {
    return this.db.getJsonScope<StoredGatewaysScope>(GATEWAYS_SCOPE, {});
  }

  private readResolvedConfig(): {
    apiKey: string;
    enabled: boolean;
    baseUrl: string;
    source: 'db' | 'env' | 'none';
    updatedAtMs?: number;
  } {
    const stored = this.readScope().composio;
    let dbKey = '';
    if (stored?.sealedApiKey) {
      try {
        dbKey = decryptVaultSecret(this.db.dataDir, stored.sealedApiKey).trim();
      } catch {
        dbKey = '';
      }
    }
    const envKey = (process.env.COMPOSIO_API_KEY ?? '').trim();
    const rawBase = stored?.baseUrl?.trim() || (process.env.COMPOSIO_BASE_URL ?? '').trim() || DEFAULT_COMPOSIO_BASE_URL;
    const baseUrl = rawBase.replace(/\/+$/, '');
    if (dbKey) {
      return {
        apiKey: dbKey,
        enabled: stored?.enabled !== false,
        baseUrl,
        source: 'db',
        updatedAtMs: stored?.updatedAtMs,
      };
    }
    if (envKey) {
      return {
        apiKey: envKey,
        enabled: stored?.enabled !== false,
        baseUrl,
        source: 'env',
        updatedAtMs: stored?.updatedAtMs,
      };
    }
    return {
      apiKey: '',
      enabled: false,
      baseUrl,
      source: 'none',
      updatedAtMs: stored?.updatedAtMs,
    };
  }

  isEnabled(): boolean {
    const cfg = this.readResolvedConfig();
    return Boolean(cfg.apiKey && cfg.enabled);
  }

  getPublicStatus(): ComposioPublicStatus {
    const cfg = this.readResolvedConfig();
    return {
      configured: Boolean(cfg.apiKey),
      enabled: Boolean(cfg.apiKey && cfg.enabled),
      baseUrl: cfg.baseUrl,
      source: cfg.source,
      ...(cfg.apiKey ? { apiKeyMasked: maskKey(cfg.apiKey) } : {}),
      ...(cfg.updatedAtMs ? { updatedAtMs: cfg.updatedAtMs } : {}),
    };
  }

  saveConfig(input: { apiKey?: string | null; enabled?: boolean; baseUrl?: string }): ComposioPublicStatus {
    const scope = this.readScope();
    const prev = scope.composio ?? {};
    let nextBase = prev.baseUrl || DEFAULT_COMPOSIO_BASE_URL;
    if (input.baseUrl !== undefined) {
      try {
        nextBase = normalizeBaseUrl(input.baseUrl);
      } catch (err) {
        throw badRequest(`Invalid Composio baseUrl: ${err instanceof Error ? err.message : 'invalid URL'}`);
      }
    }
    let nextSealed = prev.sealedApiKey;
    if (input.apiKey === null || input.apiKey === '') {
      nextSealed = undefined;
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      nextSealed = encryptVaultSecret(this.db.dataDir, input.apiKey.trim());
    }
    const next: StoredComposioConfig = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (prev.enabled ?? true),
      baseUrl: nextBase,
      ...(nextSealed ? { sealedApiKey: nextSealed } : {}),
      updatedAtMs: Date.now(),
    };
    this.db.setJsonScope(GATEWAYS_SCOPE, { ...scope, composio: next });
    this.authConfigCache.clear();
    this.onChanged?.({ type: 'gateway-updated', provider: 'composio' });
    return this.getPublicStatus();
  }

  private async requestJson(
    pathAndQuery: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (init.signal?.aborted) {
      const reason = init.signal.reason;
      if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
        throw reason;
      }
      throw Object.assign(
        new Error(typeof reason === 'string' && reason.trim() ? reason : 'Composio request aborted'),
        { name: 'AbortError' },
      );
    }
    const cfg = this.readResolvedConfig();
    if (!cfg.apiKey) {
      throw badRequest('Composio API key is not configured');
    }
    const url = `${cfg.baseUrl}${pathAndQuery.startsWith('/') ? '' : '/'}${pathAndQuery}`;
    try {
      await assertSafeFetchUrl(url, false, this.lookupFn);
    } catch (err) {
      throw badRequest(`Composio URL blocked: ${err instanceof Error ? err.message : 'unsafe URL'}`);
    }
    const headers: Record<string, string> = {
      'x-api-key': cfg.apiKey,
      Accept: 'application/json',
    };
    let bodyStr: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(init.body);
    }
    const timeoutSignal = AbortSignal.timeout(30_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const resp = await this.fetchImpl(url, {
      method: init.method ?? 'GET',
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      redirect: 'error',
      signal,
    });
    const { text } = await readBoundedResponseText(resp, 2 * 1024 * 1024, {
      throwOnExceed: true,
      label: 'Composio response',
    });
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text.slice(0, 400) };
    }
    if (!resp.ok) {
      const msg =
        (parsed && typeof parsed === 'object' && 'message' in parsed && typeof (parsed as Record<string, unknown>).message === 'string'
          ? (parsed as Record<string, unknown>).message
          : (parsed && typeof parsed === 'object' && 'error' in parsed ? JSON.stringify((parsed as Record<string, unknown>).error) : text.slice(0, 200))) as string;
      throw new Error(`Composio API error (${resp.status}): ${msg}`);
    }
    return parsed;
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number; authConfigCount?: number; error?: string }> {
    const start = Date.now();
    try {
      const data = await this.requestJson('/auth_configs?limit=1');
      const items = extractItemsArray(data);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        authConfigCount: items.length,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listToolkits(query?: string, limit = 50): Promise<ComposioToolkitItem[]> {
    const capped = Math.max(1, Math.min(200, limit));
    const params = new URLSearchParams({ limit: String(capped) });
    if (query?.trim()) {
      params.set('search', query.trim());
    }
    const data = await this.requestJson(`/toolkits?${params.toString()}`);
    const items = extractItemsArray(data);
    return items
      .map((raw) => {
        if (!raw || typeof raw !== 'object') return null;
        const r = raw as Record<string, unknown>;
        const slug = String(r.slug ?? r.key ?? r.id ?? '').trim().toLowerCase();
        if (!slug) return null;
        return {
          slug,
          name: String(r.name ?? slug),
          ...(typeof r.meta === 'object' && r.meta && typeof (r.meta as Record<string, unknown>).description === 'string'
            ? { description: String((r.meta as Record<string, unknown>).description) }
            : typeof r.description === 'string'
              ? { description: r.description }
              : {}),
          ...(typeof r.meta === 'object' && r.meta && typeof (r.meta as Record<string, unknown>).logo === 'string'
            ? { logo: String((r.meta as Record<string, unknown>).logo) }
            : typeof r.logo === 'string'
              ? { logo: r.logo }
              : {}),
          noAuth: Boolean(r.no_auth),
        } as ComposioToolkitItem;
      })
      .filter((x): x is ComposioToolkitItem => Boolean(x));
  }

  async ensureManagedAuthConfig(toolkitSlug: string, displayName?: string): Promise<{ authConfigId: string }> {
    const slug = toolkitSlug.trim().toLowerCase();
    const cached = this.authConfigCache.get(slug);
    if (cached) return { authConfigId: cached };

    const existing = await this.requestJson(`/auth_configs?toolkit_slug=${encodeURIComponent(slug)}`);
    const items = extractItemsArray(existing);
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const id = String(r.id ?? '').trim();
      const status = String(r.status ?? 'ENABLED').toUpperCase();
      if (id && status !== 'DISABLED') {
        this.authConfigCache.set(slug, id);
        return { authConfigId: id };
      }
    }

    const created = (await this.requestJson('/auth_configs', {
      method: 'POST',
      body: {
        toolkit: { slug },
        auth_config: {
          type: 'use_composio_managed_auth',
          name: `RokBot ${displayName || slug}`,
        },
      },
    })) as Record<string, unknown>;

    const createdObj =
      created?.auth_config && typeof created.auth_config === 'object'
        ? (created.auth_config as Record<string, unknown>)
        : created;
    const authConfigId = String(createdObj?.id ?? '').trim();
    if (!authConfigId) {
      throw new Error(`Composio did not return an auth_config id for toolkit "${slug}"`);
    }
    this.authConfigCache.set(slug, authConfigId);
    return { authConfigId };
  }

  async createConnectLink(params: {
    toolkitSlug: string;
    displayName?: string;
    userId: string;
    callbackUrl: string;
  }): Promise<{ redirectUrl: string; connectedAccountId: string; authConfigId: string }> {
    const { authConfigId } = await this.ensureManagedAuthConfig(params.toolkitSlug, params.displayName);
    const resp = (await this.requestJson('/connected_accounts/link', {
      method: 'POST',
      body: {
        auth_config_id: authConfigId,
        user_id: params.userId,
        callback_url: params.callbackUrl,
      },
    })) as Record<string, unknown>;
    const redirectUrl = String(resp.redirect_url ?? resp.redirectUrl ?? '').trim();
    const connectedAccountId = String(resp.connected_account_id ?? resp.connectedAccountId ?? resp.id ?? '').trim();
    if (!redirectUrl) {
      throw new Error('Composio did not return a Connect Link redirect_url');
    }
    if (!connectedAccountId) {
      throw new Error('Composio did not return a Connect Link connected_account_id');
    }
    return { redirectUrl, connectedAccountId, authConfigId };
  }

  async getConnectedAccount(connectedAccountId: string): Promise<Record<string, unknown>> {
    const data = await this.requestJson(`/connected_accounts/${encodeURIComponent(connectedAccountId)}`);
    return (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  }

  async listToolkitTools(toolkitSlug: string, limit = 30): Promise<ConnectorToolDef[]> {
    const slug = toolkitSlug.trim().toLowerCase();
    const data = await this.requestJson(`/tools?toolkits=${encodeURIComponent(slug)}&limit=${Math.max(1, Math.min(100, limit))}`);
    const items = extractItemsArray(data);
    const out: ConnectorToolDef[] = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const name = String(r.slug ?? r.name ?? '').trim();
      if (!name) continue;
      const rawSchema = r.input_parameters ?? r.inputParameters ?? r.parameters;
      const inputSchema =
        rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
          ? (rawSchema as Record<string, unknown>)
          : { type: 'object', properties: {} };
      out.push({
        name,
        title: typeof r.name === 'string' ? r.name : name,
        description: String(r.description ?? ''),
        inputSchema,
        enabled: true,
      });
    }
    return out;
  }

  async executeTool(params: {
    toolSlug: string;
    userId: string;
    connectedAccountId?: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ output: unknown; isError?: boolean }> {
    const resp = (await this.requestJson(`/tools/execute/${encodeURIComponent(params.toolSlug)}`, {
      method: 'POST',
      body: {
        user_id: params.userId,
        ...(params.connectedAccountId ? { connected_account_id: params.connectedAccountId } : {}),
        arguments: params.args,
      },
      signal: params.signal,
    })) as Record<string, unknown>;
    const successful = resp?.successful !== false;
    const data = resp?.data !== undefined ? resp.data : resp;
    if (!successful) {
      return {
        output: { error: typeof resp?.error === 'string' ? resp.error : 'Composio tool execution failed', detail: data },
        isError: true,
      };
    }
    return { output: data };
  }
}

function extractItemsArray(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    const r = data as Record<string, unknown>;
    if (Array.isArray(r.items)) return r.items;
    if (Array.isArray(r.data)) return r.data;
    if (Array.isArray(r.results)) return r.results;
  }
  return [];
}
