import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { scopeAllowedForWrite } from './persistence.js';
import {
  effectiveScopeForQuery,
  extractHitsFromArray,
  mergeScopedHits,
  resolveScopedOutcomes,
  runScopedRecallBranch,
  type ScopedRecallOutcome,
} from './recall.js';
import { errorTagFromException, safeJsonRequest, type FetchFn } from './transport.js';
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
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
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

  private async runRecallRequest(
    params: Parameters<ExternalMemoryProviderAdapter['recall']>[0],
    opts?: { isPrefetch?: boolean },
  ): Promise<ExternalMemoryHit[]> {
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    const ws = encodeURIComponent(this.config.namespace || 'rokbot');
    const branchTimeoutMs = opts?.isPrefetch ? params.timeoutMs : undefined;
    const runRecall = async (peerScope: 'agent' | 'user', rawId: string): Promise<ScopedRecallOutcome> => {
      try {
        const peer = encodeURIComponent(this.peerIdFor(peerScope, rawId));
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v2/workspaces/${ws}/peers/${peer}/search`,
          method: 'POST',
          headers: this.headers(),
          body: { query: params.query, limit: params.limit },
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.status === 404) return { status: 'ok', hits: [] };
        if (!res.ok) return { status: 'error', hits: [] };
        const arr = Array.isArray(res.data)
          ? res.data
          : Array.isArray((res.data as { items?: unknown[]; results?: unknown[] } | null)?.items)
            ? (res.data as { items: unknown[] }).items
            : Array.isArray((res.data as { results?: unknown[] } | null)?.results)
              ? (res.data as { results: unknown[] }).results
              : [];
        return {
          status: 'ok',
          hits: extractHitsFromArray(arr, this.kind, params.limit, { scope: peerScope }),
        };
      } catch {
        return { status: 'error', hits: [] };
      }
    };
    if (effScope === 'all') {
      const [uOutcome, aOutcome] = await Promise.all([
        runScopedRecallBranch(() => runRecall('user', params.userId), branchTimeoutMs),
        runScopedRecallBranch(() => runRecall('agent', params.agentId), branchTimeoutMs),
      ]);
      resolveScopedOutcomes([uOutcome, aOutcome], { throwOnAllFailed: Boolean(opts?.isPrefetch) });
      return mergeScopedHits(aOutcome.hits, uOutcome.hits, params.limit);
    }
    const single = await runScopedRecallBranch(
      () => runRecall(effScope, effScope === 'agent' ? params.agentId : params.userId),
      branchTimeoutMs,
    );
    resolveScopedOutcomes([single], { throwOnAllFailed: Boolean(opts?.isPrefetch) });
    return single.hits;
  }

  async recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]): Promise<ExternalMemoryHit[]> {
    return this.runRecallRequest(params, { isPrefetch: false });
  }

  async prefetch(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['prefetch']>>[0]) {
    return this.runRecallRequest(params, { isPrefetch: true });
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

  async forgetOwner(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forgetOwner']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    const ownerId = params.ownerId.trim();
    if (!ownerId) return { ok: true, deleted: 0 };
    try {
      const ws = encodeURIComponent(this.config.namespace || 'rokbot');
      const peer = encodeURIComponent(this.peerIdFor(params.scope, ownerId));
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v2/workspaces/${ws}/peers/${peer}`,
        method: 'DELETE',
        headers: this.headers(),
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (res.status === 404) return { ok: true, deleted: 0, statusCode: 404 };
      return {
        ok: res.ok,
        deleted: res.ok ? 1 : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return { ok: false, deleted: 0, error: err instanceof Error ? err.name : 'unknown_error' };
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
