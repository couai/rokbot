import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { forgetByIdOrContent, scopeAllowedForWrite } from './persistence.js';
import { effectiveScopeForQuery, extractHitsFromArray } from './recall.js';
import { safeJsonRequest, type FetchFn } from './transport.js';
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
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.ok) written += 1;
      }
      return { ok: written > 0, written };
    } catch {
      return { ok: false, written: 0 };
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
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      }),
    );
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
