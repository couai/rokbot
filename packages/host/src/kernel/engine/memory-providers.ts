import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import { assertSafeFetchUrl, type DnsLookupFn } from '../../util/ssrf.js';

export const DEFAULT_EXTERNAL_MEMORY_BASE_URLS: Record<
  Exclude<ExternalMemoryProviderKind, 'none'>,
  string
> = {
  mem0: 'https://api.mem0.ai',
  supermemory: 'https://api.supermemory.ai',
  honcho: 'https://api.honcho.dev',
  hindsight: 'http://127.0.0.1:8888',
};

export interface ExternalMemoryHit {
  id?: string;
  content: string;
  score?: number;
  category?: string;
  provider: ExternalMemoryProviderKind;
  metadata?: Record<string, unknown>;
}

export interface ExternalMemoryRetainItem {
  content: string;
  category: string;
  title?: string;
  tags?: string[];
}

export interface ExternalMemoryProviderAdapter {
  kind: ExternalMemoryProviderKind;
  testConnection(signal?: AbortSignal): Promise<{
    ok: boolean;
    latencyMs: number;
    statusCode?: number;
    detail: string;
  }>;
  recall(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user' | 'all';
    query: string;
    limit: number;
    signal?: AbortSignal;
  }): Promise<ExternalMemoryHit[]>;
  retain(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user';
    items: ExternalMemoryRetainItem[];
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; written: number }>;
}

type FetchFn = typeof fetch;

function resolveBaseUrl(kind: Exclude<ExternalMemoryProviderKind, 'none'>, configured?: string): string {
  const clean = String(configured ?? '').trim().replace(/\/+$/, '');
  return clean || DEFAULT_EXTERNAL_MEMORY_BASE_URLS[kind];
}

function combinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const clamped = Math.min(30_000, Math.max(2_000, timeoutMs || 15_000));
  const timer = AbortSignal.timeout(clamped);
  if (!external) return timer;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([external, timer]);
  }
  return timer;
}

async function safeJsonRequest(params: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  allowLocalhost: boolean;
  signal?: AbortSignal;
  fetchImpl: FetchFn;
  lookupFn?: DnsLookupFn;
}): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  await assertSafeFetchUrl(params.url, params.allowLocalhost, params.lookupFn);
  const res = await params.fetchImpl(params.url, {
    method: params.method,
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...params.headers,
    },
    ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
    signal: combinedSignal(params.timeoutMs, params.signal),
  });
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data, text };
}

function extractHitsFromArray(
  arr: unknown[],
  kind: ExternalMemoryProviderKind,
  limit: number,
): ExternalMemoryHit[] {
  const out: ExternalMemoryHit[] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const content = String(obj.memory ?? obj.content ?? obj.text ?? obj.chunk ?? obj.document ?? '').trim();
    if (!content) continue;
    out.push({
      ...(obj.id !== undefined ? { id: String(obj.id) } : {}),
      content,
      ...(typeof obj.score === 'number' ? { score: obj.score } : {}),
      ...(typeof obj.category === 'string' ? { category: obj.category } : {}),
      provider: kind,
      ...(obj.metadata && typeof obj.metadata === 'object' ? { metadata: obj.metadata as Record<string, unknown> } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

class Mem0Adapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'mem0';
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

  async recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]): Promise<ExternalMemoryHit[]> {
    try {
      const ns = this.config.namespace?.trim();
      const ownerKey = ns ? `${ns}:${params.userId}` : params.userId;
      const runSearch = async (includeAgent: boolean): Promise<ExternalMemoryHit[]> => {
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
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (!res.ok) return [];
        const arr = Array.isArray(res.data)
          ? res.data
          : Array.isArray((res.data as { results?: unknown[] } | null)?.results)
            ? (res.data as { results: unknown[] }).results
            : [];
        return extractHitsFromArray(arr, this.kind, params.limit);
      };
      if (params.scope === 'all') {
        const [uHits, aHits] = await Promise.all([runSearch(false), runSearch(true)]);
        const seen = new Set<string>();
        const merged: ExternalMemoryHit[] = [];
        for (const h of [...aHits, ...uHits]) {
          const key = h.id ?? h.content;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(h);
          if (merged.length >= params.limit) break;
        }
        return merged;
      }
      return await runSearch(params.scope === 'agent');
    } catch {
      return [];
    }
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0) return { ok: true, written: 0 };
    try {
      const ns = this.config.namespace?.trim();
      const ownerKey = ns ? `${ns}:${params.userId}` : params.userId;
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/memories/`,
        method: 'POST',
        headers: this.headers(),
        body: {
          messages: params.items.map((it) => ({ role: 'user', content: it.content })),
          user_id: ownerKey,
          ...(params.scope === 'agent' ? { agent_id: params.agentId } : {}),
          metadata: { source: 'rokbot', categories: [...new Set(params.items.map((i) => i.category))] },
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
}

class SupermemoryAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'supermemory';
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
    try {
      const ns = this.config.namespace?.trim();
      const prefix = ns ? `${ns}:` : '';
      const tags =
        params.scope === 'all'
          ? [`${prefix}user:${params.userId}`, `${prefix}agent:${params.agentId}`]
          : [params.scope === 'agent' ? `${prefix}agent:${params.agentId}` : `${prefix}user:${params.userId}`];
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
      return extractHitsFromArray(arr, this.kind, params.limit);
    } catch {
      return [];
    }
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0) return { ok: true, written: 0 };
    try {
      const ns = this.config.namespace?.trim();
      const prefix = ns ? `${ns}:` : '';
      const tag = params.scope === 'agent' ? `${prefix}agent:${params.agentId}` : `${prefix}user:${params.userId}`;
      let written = 0;
      for (const item of params.items.slice(0, 10)) {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v3/documents`,
          method: 'POST',
          headers: this.headers(),
          body: {
            content: item.content,
            containerTags: [tag],
            metadata: { source: 'rokbot', category: item.category, ...(item.title ? { title: item.title } : {}) },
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
}

class HonchoAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'honcho';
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
    try {
      const ws = encodeURIComponent(this.config.namespace || 'rokbot');
      const runRecall = async (peerId: string): Promise<ExternalMemoryHit[]> => {
        const peer = encodeURIComponent(peerId);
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
        return extractHitsFromArray(arr, this.kind, params.limit);
      };
      if (params.scope === 'all') {
        const [uHits, aHits] = await Promise.all([runRecall(params.userId), runRecall(params.agentId)]);
        const seen = new Set<string>();
        const merged: ExternalMemoryHit[] = [];
        for (const h of [...aHits, ...uHits]) {
          const key = h.id ?? h.content;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(h);
          if (merged.length >= params.limit) break;
        }
        return merged;
      }
      return await runRecall(params.scope === 'agent' ? params.agentId : params.userId);
    } catch {
      return [];
    }
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0) return { ok: true, written: 0 };
    try {
      const ws = encodeURIComponent(this.config.namespace || 'rokbot');
      const peer = encodeURIComponent(params.scope === 'agent' ? params.agentId : params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v2/workspaces/${ws}/peers/${peer}/messages`,
        method: 'POST',
        headers: this.headers(),
        body: {
          messages: params.items.map((it) => ({
            content: it.content,
            metadata: { source: 'rokbot', category: it.category },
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
}

class HindsightAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'hindsight';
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

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    const bank = encodeURIComponent(this.config.namespace || 'rokbot');
    try {
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/memories/recall`,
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
        detail: res.ok ? 'Connected to Hindsight' : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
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
    try {
      const ns = this.config.namespace?.trim();
      const bank = (peerId: string) => encodeURIComponent(ns ? `${ns}:${peerId}` : peerId);
      const runRecall = async (peerId: string): Promise<ExternalMemoryHit[]> => {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v1/default/banks/${bank(peerId)}/memories/recall`,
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
          : Array.isArray((res.data as { results?: unknown[]; memories?: unknown[] } | null)?.results)
            ? (res.data as { results: unknown[] }).results
            : Array.isArray((res.data as { memories?: unknown[] } | null)?.memories)
              ? (res.data as { memories: unknown[] }).memories
              : [];
        return extractHitsFromArray(arr, this.kind, params.limit);
      };
      if (params.scope === 'all') {
        const [uHits, aHits] = await Promise.all([runRecall(params.userId), runRecall(params.agentId)]);
        const seen = new Set<string>();
        const merged: ExternalMemoryHit[] = [];
        for (const h of [...aHits, ...uHits]) {
          const key = h.id ?? h.content;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(h);
          if (merged.length >= params.limit) break;
        }
        return merged;
      }
      return await runRecall(params.scope === 'agent' ? params.agentId : params.userId);
    } catch {
      return [];
    }
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0) return { ok: true, written: 0 };
    try {
      const ns = this.config.namespace?.trim();
      const peerId = params.scope === 'agent' ? params.agentId : params.userId;
      const bank = encodeURIComponent(ns ? `${ns}:${peerId}` : peerId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/memories`,
        method: 'POST',
        headers: this.headers(),
        body: {
          items: params.items.map((it) => ({
            content: it.content,
            context: it.category,
            metadata: { source: 'rokbot', ...(it.title ? { title: it.title } : {}), ...(it.tags?.length ? { tags: it.tags } : {}) },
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
}

export function createExternalMemoryProvider(
  config: ExternalMemoryProviderConfig,
  apiKey: string | null,
  fetchImpl: FetchFn = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): ExternalMemoryProviderAdapter | null {
  switch (config.provider) {
    case 'mem0':
      return new Mem0Adapter(config, apiKey, fetchImpl, lookupFn);
    case 'supermemory':
      return new SupermemoryAdapter(config, apiKey, fetchImpl, lookupFn);
    case 'honcho':
      return new HonchoAdapter(config, apiKey, fetchImpl, lookupFn);
    case 'hindsight':
      return new HindsightAdapter(config, apiKey, fetchImpl, lookupFn);
    case 'none':
    default:
      return null;
  }
}
