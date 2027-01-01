import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { scopeAllowedForWrite } from './persistence.js';
import {
  dedupeHindsightHits,
  effectiveScopeForQuery,
  mergeScopedHits,
  resolveScopedOutcomes,
  runScopedRecallBranch,
  type ScopedRecallOutcome,
} from './recall.js';
import { errorTagFromException, safeJsonRequest, type FetchFn } from './transport.js';
import type { ExternalMemoryHit, ExternalMemoryProviderAdapter } from './types.js';

const MAX_CONFIGURED_BANKS_PER_FETCH = 2048;
const configuredObservationBanks = new WeakMap<FetchFn, Set<string>>();
const pendingObservationConfigs = new WeakMap<FetchFn, Map<string, Promise<void>>>();

export class HindsightAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'hindsight';
  readonly label = 'Hindsight';
  private readonly baseUrl: string;

  constructor(
    private readonly config: ExternalMemoryProviderConfig,
    private readonly apiKey: string | null,
    private readonly fetchImpl: FetchFn,
    private readonly lookupFn?: DnsLookupFn,
  ) {
    this.baseUrl = resolveBaseUrl('hindsight', config.baseUrl);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.config.headers ?? {}) };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private bankFor(scope: 'agent' | 'user', id: string): string {
    const ns = this.config.namespace?.trim();
    const prefix = ns ? `${ns}:` : '';
    return encodeURIComponent(`${prefix}${scope}:${id}`);
  }

  private bankCacheKey(bank: string): string {
    return `${this.baseUrl}::${bank}`;
  }

  private clearBankObservationConfigured(bank: string): void {
    configuredObservationBanks.get(this.fetchImpl)?.delete(this.bankCacheKey(bank));
  }

  private ensureBankObservationsDisabled(bank: string): Promise<void> {
    const cacheKey = this.bankCacheKey(bank);
    let configured = configuredObservationBanks.get(this.fetchImpl);
    if (configured?.has(cacheKey)) return Promise.resolve();
    if (!configured) {
      configured = new Set<string>();
      configuredObservationBanks.set(this.fetchImpl, configured);
    }

    let pending = pendingObservationConfigs.get(this.fetchImpl);
    if (!pending) {
      pending = new Map<string, Promise<void>>();
      pendingObservationConfigs.set(this.fetchImpl, pending);
    }
    const existing = pending.get(cacheKey);
    if (existing) return existing;

    const work = (async () => {
      try {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v1/default/banks/${bank}/config`,
          method: 'PATCH',
          headers: this.headers(),
          body: { updates: { enable_observations: false } },
          timeoutMs: Math.min(5000, this.config.timeoutMs || 5000),
          allowLocalhost: this.config.allowLocalhost,
          allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.ok) {
          if (configured!.size >= MAX_CONFIGURED_BANKS_PER_FETCH) {
            const oldest = configured!.values().next().value;
            if (oldest !== undefined) configured!.delete(oldest);
          }
          configured!.add(cacheKey);
        }
      } catch {
        // Best-effort bank config update: never block recall or retain
      } finally {
        pending!.delete(cacheKey);
      }
    })();
    pending.set(cacheKey, work);
    return work;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    const bank = encodeURIComponent(this.config.namespace || 'rokbot');
    try {
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/memories/recall`,
        method: 'POST',
        headers: this.headers(),
        body: { query: 'ping', budget: 'low', max_tokens: 128 },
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
        detail: res.ok
          ? 'Connected to Hindsight (read-only recall probe OK)'
          : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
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
    const limit = Number.isFinite(params.limit) ? Math.max(1, Math.floor(params.limit)) : 8;
    const budget = opts?.isPrefetch ? 'low' : limit <= 4 ? 'low' : 'mid';
    const maxTokens = opts?.isPrefetch
      ? Math.min(1024, Math.max(256, limit * 160))
      : Math.min(4096, Math.max(256, limit * 256));
    const branchTimeoutMs = opts?.isPrefetch ? params.timeoutMs : undefined;
    const runRecall = async (peerScope: 'agent' | 'user', rawId: string): Promise<ScopedRecallOutcome> => {
      try {
        const bank = this.bankFor(peerScope, rawId);
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v1/default/banks/${bank}/memories/recall`,
          method: 'POST',
          headers: this.headers(),
          body: { query: params.query, budget, max_tokens: maxTokens },
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.status === 404) return { status: 'ok', hits: [] };
        if (!res.ok) return { status: 'error', hits: [] };
        void this.ensureBankObservationsDisabled(bank);
        const arr = Array.isArray(res.data)
          ? res.data
          : Array.isArray((res.data as { results?: unknown[]; memories?: unknown[] } | null)?.results)
            ? (res.data as { results: unknown[] }).results
            : Array.isArray((res.data as { memories?: unknown[] } | null)?.memories)
              ? (res.data as { memories: unknown[] }).memories
              : [];
        return {
          status: 'ok',
          hits: dedupeHindsightHits(arr, this.kind, limit, { scope: peerScope }).slice(0, limit),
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
      return mergeScopedHits(aOutcome.hits, uOutcome.hits, limit).slice(0, limit);
    }
    const singleOutcome = await runScopedRecallBranch(
      () => runRecall(effScope, effScope === 'agent' ? params.agentId : params.userId),
      branchTimeoutMs,
    );
    resolveScopedOutcomes([singleOutcome], { throwOnAllFailed: Boolean(opts?.isPrefetch) });
    return singleOutcome.hits;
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
      const bank = this.bankFor(params.scope, params.scope === 'agent' ? params.agentId : params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/memories`,
        method: 'POST',
        headers: this.headers(),
        body: {
          items: params.items.map((it) => {
            const tags = Array.isArray(it.tags)
              ? it.tags.map((t) => String(t).trim()).filter(Boolean)
              : [];
            return {
              content: it.content,
              context: it.category,
              ...(it.id ? { document_id: it.id } : {}),
              ...(tags.length > 0 ? { tags } : {}),
              metadata: {
                source: 'rokbot',
                scope: params.scope,
                ...(it.title ? { title: it.title } : {}),
              },
            };
          }),
        },
        timeoutMs: this.config.retainTimeoutMs ?? 60_000,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (res.ok) {
        void this.ensureBankObservationsDisabled(bank);
      }
      return {
        ok: res.ok,
        written: res.ok ? params.items.length : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        written: 0,
        error: errorTagFromException(err),
      };
    }
  }

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    const documentId = params.itemId?.trim();
    if (!documentId) return { ok: true, deleted: 0 };
    try {
      const bank = this.bankFor(params.scope, params.scope === 'agent' ? params.agentId : params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/documents/${encodeURIComponent(documentId)}`,
        method: 'DELETE',
        headers: this.headers(),
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (res.status === 404) {
        return { ok: true, deleted: 0, statusCode: 404 };
      }
      const unitsDeleted = Number((res.data as { memory_units_deleted?: unknown } | null)?.memory_units_deleted);
      return {
        ok: res.ok,
        deleted: res.ok ? (Number.isFinite(unitsDeleted) && unitsDeleted > 0 ? unitsDeleted : 1) : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        deleted: 0,
        error: errorTagFromException(err),
      };
    }
  }

  async forgetOwner(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forgetOwner']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    const ownerId = params.ownerId.trim();
    if (!ownerId) return { ok: true, deleted: 0 };
    try {
      const bank = this.bankFor(params.scope, ownerId);
      this.clearBankObservationConfigured(bank);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}`,
        method: 'DELETE',
        headers: this.headers(),
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (res.status === 404) {
        return { ok: true, deleted: 0, statusCode: 404 };
      }
      return {
        ok: res.ok,
        deleted: res.ok ? 1 : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        deleted: 0,
        error: errorTagFromException(err),
      };
    }
  }

  async syncTurn(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['syncTurn']>>[0]) {
    const res = await this.retain({
      userId: params.userId,
      agentId: params.agentId,
      scope: params.scope,
      items: [
        { content: `User: ${params.userText}${params.assistantText ? `\nAssistant: ${params.assistantText}` : ''}`, category: 'fact' },
      ],
      signal: params.signal,
    });
    return { ok: res.ok };
  }
}
