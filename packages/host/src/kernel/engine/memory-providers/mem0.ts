import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { forgetByIdOrContent, scopeAllowedForWrite } from './persistence.js';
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

export class Mem0Adapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'mem0';
  readonly label = 'Mem0';
  private readonly baseUrl: string;

  constructor(
    private readonly config: ExternalMemoryProviderConfig,
    private readonly apiKey: string | null,
    private readonly fetchImpl: FetchFn,
    private readonly lookupFn?: DnsLookupFn,
  ) {
    this.baseUrl = resolveBaseUrl('mem0', config.baseUrl);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.config.headers ?? {}) };
    if (this.apiKey) h.Authorization = `Token ${this.apiKey}`;
    return h;
  }

  private ownerKey(userId: string): string {
    const ns = this.config.namespace?.trim();
    return ns ? `${ns}:${userId}` : userId;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    try {
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/memories/search/`,
        method: 'POST',
        headers: this.headers(),
        body: { query: 'ping', user_id: this.config.namespace || 'rokbot-healthcheck', limit: 1 },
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
        detail: res.ok ? 'Connected to Mem0' : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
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
    const ownerKey = this.ownerKey(params.userId);
    const branchTimeoutMs = opts?.isPrefetch ? params.timeoutMs : undefined;
    const runSearch = async (includeAgent: boolean): Promise<ScopedRecallOutcome> => {
      try {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v1/memories/search/`,
          method: 'POST',
          headers: this.headers(),
          body: {
            query: params.query,
            user_id: ownerKey,
            ...(includeAgent ? { agent_id: params.agentId } : {}),
            limit: params.limit,
          },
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
          : Array.isArray((res.data as { results?: unknown[] } | null)?.results)
            ? (res.data as { results: unknown[] }).results
            : [];
        return {
          status: 'ok',
          hits: extractHitsFromArray(arr, this.kind, params.limit, {
            scope: includeAgent ? 'agent' : 'user',
          }),
        };
      } catch {
        return { status: 'error', hits: [] };
      }
    };
    if (effScope === 'all') {
      const [uOutcome, aOutcome] = await Promise.all([
        runScopedRecallBranch(() => runSearch(false), branchTimeoutMs),
        runScopedRecallBranch(() => runSearch(true), branchTimeoutMs),
      ]);
      resolveScopedOutcomes([uOutcome, aOutcome], { throwOnAllFailed: Boolean(opts?.isPrefetch) });
      return mergeScopedHits(aOutcome.hits, uOutcome.hits, params.limit);
    }
    const single = await runScopedRecallBranch(() => runSearch(effScope === 'agent'), branchTimeoutMs);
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
      const ownerKey = this.ownerKey(params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/memories/`,
        method: 'POST',
        headers: this.headers(),
        body: {
          messages: params.items.map((it) => ({ role: 'user', content: it.content })),
          user_id: ownerKey,
          ...(params.scope === 'agent' ? { agent_id: params.agentId } : {}),
          metadata: { source: 'rokbot', scope: params.scope, categories: [...new Set(params.items.map((i) => i.category))] },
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
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    return forgetByIdOrContent(this, params, (id) =>
      safeJsonRequest({
        url: `${this.baseUrl}/v1/memories/${encodeURIComponent(id)}/`,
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
      const qs = new URLSearchParams();
      if (params.scope === 'user') {
        qs.set('user_id', this.ownerKey(ownerId));
      } else {
        if (params.userId) qs.set('user_id', this.ownerKey(params.userId));
        qs.set('agent_id', ownerId);
      }
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/memories/?${qs.toString()}`,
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
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true };
    try {
      const ownerKey = this.ownerKey(params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/memories/`,
        method: 'POST',
        headers: this.headers(),
        body: {
          messages: [
            { role: 'user', content: params.userText },
            ...(params.assistantText ? [{ role: 'assistant', content: params.assistantText }] : []),
          ],
          user_id: ownerKey,
          ...(params.scope === 'agent' ? { agent_id: params.agentId } : {}),
          metadata: { source: 'rokbot', scope: params.scope, event: 'sync_turn' },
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
