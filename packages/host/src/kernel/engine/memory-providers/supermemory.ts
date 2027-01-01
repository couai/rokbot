import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { forgetByIdOrContent, scopeAllowedForWrite } from './persistence.js';
import { effectiveScopeForQuery, extractHitsFromArray } from './recall.js';
import { errorTagFromException, safeJsonRequest, type FetchFn } from './transport.js';
import type { ExternalMemoryHit, ExternalMemoryProviderAdapter } from './types.js';

export class SupermemoryAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'supermemory';
  readonly label = 'Supermemory';
  private readonly baseUrl: string;

  constructor(
    private readonly config: ExternalMemoryProviderConfig,
    private readonly apiKey: string | null,
    private readonly fetchImpl: FetchFn,
    private readonly lookupFn?: DnsLookupFn,
  ) {
    this.baseUrl = resolveBaseUrl('supermemory', config.baseUrl);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.config.headers ?? {}) };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private tagFor(scope: 'agent' | 'user', id: string): string {
    const ns = this.config.namespace?.trim();
    const prefix = ns ? `${ns}:` : '';
    return `${prefix}${scope}:${id}`;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    try {
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v3/search`,
        method: 'POST',
        headers: this.headers(),
        body: { q: 'ping', limit: 1, ...(this.config.namespace ? { containerTags: [this.config.namespace] } : {}) },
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
        detail: res.ok ? 'Connected to Supermemory' : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : 'Connection failed',
      };
    }
  }

  async recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]): Promise<ExternalMemoryHit[]> {
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    try {
      const tags =
        effScope === 'all'
          ? [this.tagFor('user', params.userId), this.tagFor('agent', params.agentId)]
          : [effScope === 'agent' ? this.tagFor('agent', params.agentId) : this.tagFor('user', params.userId)];
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v3/search`,
        method: 'POST',
        headers: this.headers(),
        body: { q: params.query, limit: params.limit, containerTags: tags },
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (!res.ok) return [];
      const arr = Array.isArray((res.data as { results?: unknown[] } | null)?.results)
        ? (res.data as { results: unknown[] }).results
        : [];
      return extractHitsFromArray(arr, this.kind, params.limit, {
        scope: effScope === 'all' ? undefined : effScope,
      });
    } catch {
      return [];
    }
  }

  async prefetch(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['prefetch']>>[0]) {
    return this.recall(params);
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0 || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true, written: 0 };
    }
    try {
      const tag = this.tagFor(params.scope, params.scope === 'agent' ? params.agentId : params.userId);
      let written = 0;
      let lastFailureStatus: number | undefined;
      for (const item of params.items.slice(0, 10)) {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v3/documents`,
          method: 'POST',
          headers: this.headers(),
          body: {
            content: item.content,
            containerTags: [tag],
            metadata: { source: 'rokbot', scope: params.scope, category: item.category, ...(item.title ? { title: item.title } : {}) },
          },
          timeoutMs: this.config.retainTimeoutMs ?? 60_000,
          allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.ok) written += 1;
        else lastFailureStatus = res.status;
      }
      return {
        ok: written > 0,
        written,
        ...(written === 0 && lastFailureStatus !== undefined ? { statusCode: lastFailureStatus } : {}),
      };
    } catch (err) {
      return { ok: false, written: 0, error: errorTagFromException(err) };
    }
  }

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    return forgetByIdOrContent(this, params, (id) =>
      safeJsonRequest({
        url: `${this.baseUrl}/v3/documents/${encodeURIComponent(id)}`,
        method: 'DELETE',
        headers: this.headers(),
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      }),
    );
  }

  async forgetOwner(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forgetOwner']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    const ownerId = params.ownerId.trim();
    if (!ownerId) return { ok: true, deleted: 0 };
    try {
      const tag = this.tagFor(params.scope, ownerId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v3/search`,
        method: 'POST',
        headers: this.headers(),
        body: { q: '*', limit: 100, containerTags: [tag] },
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (res.status === 404) return { ok: true, deleted: 0, statusCode: 404 };
      if (!res.ok) return { ok: false, deleted: 0, statusCode: res.status };
      const arr = Array.isArray((res.data as { results?: unknown[] } | null)?.results)
        ? (res.data as { results: unknown[] }).results
        : [];
      let deleted = 0;
      let failedStatus: number | undefined;
      for (const item of arr) {
        const id = item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined;
        if (!id) continue;
        const delRes = await safeJsonRequest({
          url: `${this.baseUrl}/v3/documents/${encodeURIComponent(String(id))}`,
          method: 'DELETE',
          headers: this.headers(),
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (delRes.ok) deleted += 1;
        else if (delRes.status !== 404) failedStatus = delRes.status;
      }
      return {
        ok: failedStatus === undefined,
        deleted,
        ...(failedStatus !== undefined ? { statusCode: failedStatus } : {}),
      };
    } catch (err) {
      return { ok: false, deleted: 0, error: err instanceof Error ? err.name : 'unknown_error' };
    }
  }

  async syncTurn(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['syncTurn']>>[0]) {
    const content = `User: ${params.userText}${params.assistantText ? `\nAssistant: ${params.assistantText}` : ''}`;
    const res = await this.retain({
      userId: params.userId,
      agentId: params.agentId,
      scope: params.scope,
      items: [{ content, category: 'fact' }],
      signal: params.signal,
    });
    return { ok: res.ok };
  }
}
