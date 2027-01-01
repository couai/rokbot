import type { ExternalMemoryCustomEndpoints, ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl, resolveCustomEndpoints } from './config.js';
import { scopeAllowedForWrite } from './persistence.js';
import { effectiveScopeForQuery, extractHitsFromArray } from './recall.js';
import { errorTagFromException, safeJsonRequest, type FetchFn } from './transport.js';
import type { ExternalMemoryHit, ExternalMemoryProviderAdapter } from './types.js';

export class CustomHttpMemoryAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'http_custom';
  readonly label = 'Custom HTTP';
  private readonly baseUrl: string;
  private readonly endpoints: Required<ExternalMemoryCustomEndpoints>;

  constructor(
    private readonly config: ExternalMemoryProviderConfig,
    private readonly apiKey: string | null,
    private readonly fetchImpl: FetchFn,
    private readonly lookupFn?: DnsLookupFn,
  ) {
    this.baseUrl = resolveBaseUrl('http_custom', config.baseUrl);
    this.endpoints = resolveCustomEndpoints(config.customEndpoints);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.config.headers ?? {}) };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private urlFor(ep: string): string {
    if (/^https?:\/\//i.test(ep)) return ep;
    return `${this.baseUrl}${ep.startsWith('/') ? '' : '/'}${ep}`;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    if (!this.baseUrl) {
      return { ok: false, latencyMs: 0, detail: 'Base URL is required for Custom HTTP provider' };
    }
    try {
      const res = await safeJsonRequest({
        url: this.urlFor(this.endpoints.health),
        method: 'GET',
        headers: this.headers(),
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return {
        ok: res.ok,
        latencyMs: Date.now() - t0,
        statusCode: res.status,
        detail: res.ok ? 'Connected to Custom HTTP memory provider' : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : 'Connection failed',
      };
    }
  }

  private async queryEndpoint(
    ep: string,
    params: Parameters<ExternalMemoryProviderAdapter['recall']>[0],
  ): Promise<ExternalMemoryHit[]> {
    if (!this.baseUrl) return [];
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    try {
      const res = await safeJsonRequest({
        url: this.urlFor(ep),
        method: 'POST',
        headers: this.headers(),
        body: {
          scope: effScope,
          userId: params.userId,
          agentId: params.agentId,
          namespace: this.config.namespace || undefined,
          query: params.query,
          limit: params.limit,
        },
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (!res.ok) return [];
      const arr = Array.isArray(res.data)
        ? res.data
        : Array.isArray((res.data as { items?: unknown[]; results?: unknown[]; memories?: unknown[] } | null)?.items)
          ? (res.data as { items: unknown[] }).items
          : Array.isArray((res.data as { results?: unknown[] } | null)?.results)
            ? (res.data as { results: unknown[] }).results
            : Array.isArray((res.data as { memories?: unknown[] } | null)?.memories)
              ? (res.data as { memories: unknown[] }).memories
              : [];
      return extractHitsFromArray(arr, this.kind, params.limit, {
        scope: effScope === 'all' ? undefined : effScope,
      });
    } catch {
      return [];
    }
  }

  recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]) {
    return this.queryEndpoint(this.endpoints.recall, params);
  }

  prefetch(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['prefetch']>>[0]) {
    return this.queryEndpoint(this.endpoints.prefetch, params);
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (!this.baseUrl || params.items.length === 0 || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true, written: 0 };
    }
    try {
      const res = await safeJsonRequest({
        url: this.urlFor(this.endpoints.retain),
        method: 'POST',
        headers: this.headers(),
        body: {
          scope: params.scope,
          userId: params.userId,
          agentId: params.agentId,
          namespace: this.config.namespace || undefined,
          items: params.items,
        },
        timeoutMs: this.config.retainTimeoutMs ?? 60_000,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return {
        ok: res.ok,
        written: res.ok ? params.items.length : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return { ok: false, written: 0, error: errorTagFromException(err) };
    }
  }

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!this.baseUrl || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true, deleted: 0 };
    }
    try {
      const res = await safeJsonRequest({
        url: this.urlFor(this.endpoints.forget),
        method: 'POST',
        headers: this.headers(),
        body: {
          scope: params.scope,
          userId: params.userId,
          agentId: params.agentId,
          namespace: this.config.namespace || undefined,
          itemId: params.itemId,
          content: params.content,
        },
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      const deleted = Number((res.data as { deleted?: number } | null)?.deleted ?? (res.ok ? 1 : 0));
      return {
        ok: res.ok,
        deleted: Number.isFinite(deleted) ? deleted : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return { ok: false, deleted: 0, error: errorTagFromException(err) };
    }
  }

  async forgetOwner(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forgetOwner']>>[0]) {
    if (!this.baseUrl || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true, deleted: 0 };
    }
    const ownerId = params.ownerId.trim();
    if (!ownerId) return { ok: true, deleted: 0 };
    try {
      const res = await safeJsonRequest({
        url: this.urlFor(this.endpoints.forget),
        method: 'POST',
        headers: this.headers(),
        body: {
          scope: params.scope,
          userId: params.scope === 'user' ? ownerId : params.userId,
          agentId: params.scope === 'agent' ? ownerId : params.agentId,
          namespace: this.config.namespace || undefined,
          forgetOwner: true,
          ownerId,
        },
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (res.status === 404) return { ok: true, deleted: 0, statusCode: 404 };
      const deleted = Number((res.data as { deleted?: number } | null)?.deleted ?? (res.ok ? 1 : 0));
      return {
        ok: res.ok,
        deleted: Number.isFinite(deleted) ? deleted : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return { ok: false, deleted: 0, error: err instanceof Error ? err.name : 'unknown_error' };
    }
  }

  async syncTurn(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['syncTurn']>>[0]) {
    if (!this.baseUrl || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true };
    }
    try {
      const res = await safeJsonRequest({
        url: this.urlFor(this.endpoints.syncTurn),
        method: 'POST',
        headers: this.headers(),
        body: {
          scope: params.scope,
          userId: params.userId,
          agentId: params.agentId,
          namespace: this.config.namespace || undefined,
          userText: params.userText,
          assistantText: params.assistantText,
        },
        timeoutMs: this.config.retainTimeoutMs ?? 60_000,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return { ok: res.ok };
    } catch {
      return { ok: false };
    }
  }
}
