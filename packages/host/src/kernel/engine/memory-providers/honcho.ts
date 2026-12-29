import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { scopeAllowedForWrite } from './persistence.js';
import { effectiveScopeForQuery, extractHitsFromArray, mergeScopedHits } from './recall.js';
import { safeJsonRequest, type FetchFn } from './transport.js';
import type { ExternalMemoryHit, ExternalMemoryProviderAdapter } from './types.js';

export class HonchoAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'honcho';
  readonly label = 'Honcho';
  private readonly baseUrl: string;

  constructor(
    private readonly config: ExternalMemoryProviderConfig,
    private readonly apiKey: string | null,
    private readonly fetchImpl: FetchFn,
    private readonly lookupFn?: DnsLookupFn,
  ) {
    this.baseUrl = resolveBaseUrl('honcho', config.baseUrl);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.config.headers ?? {}) };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private peerIdFor(scope: 'agent' | 'user', id: string): string {
    return `${scope}:${id}`;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    const ws = encodeURIComponent(this.config.namespace || 'rokbot');
    try {
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v2/workspaces/${ws}/peers/rokbot-healthcheck/search`,
        method: 'POST',
        headers: this.headers(),
        body: { query: 'ping', limit: 1 },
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
        detail: res.ok ? 'Connected to Honcho' : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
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
      const ws = encodeURIComponent(this.config.namespace || 'rokbot');
      const runRecall = async (peerScope: 'agent' | 'user', rawId: string): Promise<ExternalMemoryHit[]> => {
        const peer = encodeURIComponent(this.peerIdFor(peerScope, rawId));
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v2/workspaces/${ws}/peers/${peer}/search`,
          method: 'POST',
          headers: this.headers(),
          body: { query: params.query, limit: params.limit },
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (!res.ok) return [];
        const arr = Array.isArray(res.data)
          ? res.data
          : Array.isArray((res.data as { items?: unknown[]; results?: unknown[] } | null)?.items)
            ? (res.data as { items: unknown[] }).items
            : Array.isArray((res.data as { results?: unknown[] } | null)?.results)
              ? (res.data as { results: unknown[] }).results
              : [];
        return extractHitsFromArray(arr, this.kind, params.limit, { scope: peerScope });
      };
      if (effScope === 'all') {
        const [uHits, aHits] = await Promise.all([
          runRecall('user', params.userId),
          runRecall('agent', params.agentId),
        ]);
        return mergeScopedHits(aHits, uHits, params.limit);
      }
      return await runRecall(effScope, effScope === 'agent' ? params.agentId : params.userId);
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
      const ws = encodeURIComponent(this.config.namespace || 'rokbot');
      const peer = encodeURIComponent(
        this.peerIdFor(params.scope, params.scope === 'agent' ? params.agentId : params.userId),
      );
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v2/workspaces/${ws}/peers/${peer}/messages`,
        method: 'POST',
        headers: this.headers(),
        body: {
          messages: params.items.map((it) => ({
            content: it.content,
            metadata: { source: 'rokbot', scope: params.scope, category: it.category },
          })),
        },
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return { ok: res.ok, written: res.ok ? params.items.length : 0 };
    } catch {
      return { ok: false, written: 0 };
    }
  }

  async syncTurn(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['syncTurn']>>[0]) {
    const res = await this.retain({
      userId: params.userId,
      agentId: params.agentId,
      scope: params.scope,
      items: [
        { content: params.userText, category: 'fact' },
        ...(params.assistantText ? [{ content: params.assistantText, category: 'fact' }] : []),
      ],
      signal: params.signal,
    });
    return { ok: res.ok };
  }
}
