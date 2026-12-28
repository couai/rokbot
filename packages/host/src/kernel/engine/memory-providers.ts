import type {
  ExternalMemoryCustomEndpoints,
  ExternalMemoryProviderConfig,
  ExternalMemoryProviderKind,
  ExternalMemoryScopePolicy,
} from '@rokbot/protocol';
import type { ConnectorsManager } from '../../connectors/manager.js';
import type { PluginEngine } from '../../plugins/engine.js';
import type { PluginMemoryProviderDef, PluginMemoryProviderEndpointDef } from '../../plugins/types.js';
import { assertSafeFetchUrl, type DnsLookupFn } from '../../util/ssrf.js';

export const DEFAULT_EXTERNAL_MEMORY_BASE_URLS: Record<
  Exclude<ExternalMemoryProviderKind, 'none' | 'http_custom' | 'plugin' | 'mcp'>,
  string
> = {
  mem0: 'https://api.mem0.ai',
  supermemory: 'https://api.supermemory.ai',
  honcho: 'https://api.honcho.dev',
  hindsight: 'http://127.0.0.1:8888',
};

export const DEFAULT_CUSTOM_HTTP_ENDPOINTS: Required<ExternalMemoryCustomEndpoints> = {
  health: '/health',
  prefetch: '/prefetch',
  recall: '/recall',
  retain: '/retain',
  forget: '/forget',
  syncTurn: '/sync-turn',
};

export interface ExternalMemoryHit {
  id?: string;
  content: string;
  score?: number;
  category?: string;
  scope?: 'agent' | 'user';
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
  label?: string;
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
  prefetch?(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user' | 'all';
    query: string;
    limit: number;
    signal?: AbortSignal;
  }): Promise<ExternalMemoryHit[]>;
  forget?(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user';
    itemId?: string;
    content?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; deleted: number }>;
  syncTurn?(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user';
    userText: string;
    assistantText: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean }>;
}

export interface CreateExternalMemoryProviderOptions {
  fetchImpl?: typeof fetch;
  lookupFn?: DnsLookupFn;
  pluginEngine?: PluginEngine;
  connectorsManager?: ConnectorsManager;
  caller?: { userId?: string; role?: 'admin' | 'member' };
}

type FetchFn = typeof fetch;

function resolveBaseUrl(
  kind: Exclude<ExternalMemoryProviderKind, 'none'>,
  configured?: string,
  fallback?: string,
): string {
  const clean = String(configured ?? '').trim().replace(/\/+$/, '');
  if (clean) return clean;
  if (fallback) return fallback.replace(/\/+$/, '');
  if (kind in DEFAULT_EXTERNAL_MEMORY_BASE_URLS) {
    return DEFAULT_EXTERNAL_MEMORY_BASE_URLS[kind as keyof typeof DEFAULT_EXTERNAL_MEMORY_BASE_URLS];
  }
  return '';
}

function combinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const clamped = Math.min(30_000, Math.max(200, timeoutMs || 15_000));
  const timer = AbortSignal.timeout(clamped);
  if (!external) return timer;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([external, timer]);
  }
  return timer;
}

function effectiveScopeForQuery(
  requested: 'agent' | 'user' | 'all',
  policy?: ExternalMemoryScopePolicy,
): 'agent' | 'user' | 'all' | null {
  const p = policy ?? 'both';
  if (p === 'both') return requested;
  if (requested === 'all') return p === 'agent_only' ? 'agent' : 'user';
  if (p === 'agent_only' && requested !== 'agent') return null;
  if (p === 'user_only' && requested !== 'user') return null;
  return requested;
}

function scopeAllowedForWrite(scope: 'agent' | 'user', policy?: ExternalMemoryScopePolicy): boolean {
  const p = policy ?? 'both';
  if (p === 'both') return true;
  if (p === 'agent_only') return scope === 'agent';
  if (p === 'user_only') return scope === 'user';
  return true;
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

function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath) return obj;
  let cur: unknown = obj;
  for (const part of dotPath.split('.')) {
    if (!part) continue;
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function extractHitsFromArray(
  arr: unknown[],
  kind: ExternalMemoryProviderKind,
  limit: number,
  opts?: { contentField?: string; idField?: string; scoreField?: string; categoryField?: string; scope?: 'agent' | 'user' },
): ExternalMemoryHit[] {
  const out: ExternalMemoryHit[] = [];
  for (const raw of arr) {
    if (typeof raw === 'string' && raw.trim()) {
      out.push({
        content: raw.trim(),
        provider: kind,
        ...(opts?.scope ? { scope: opts.scope } : {}),
      });
      if (out.length >= limit) break;
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const contentRaw =
      (opts?.contentField ? obj[opts.contentField] : undefined) ??
      obj.memory ??
      obj.content ??
      obj.text ??
      obj.chunk ??
      obj.document;
    const content = String(contentRaw ?? '').trim();
    if (!content) continue;
    const idRaw = (opts?.idField ? obj[opts.idField] : undefined) ?? obj.id;
    const scoreRaw = (opts?.scoreField ? obj[opts.scoreField] : undefined) ?? obj.score;
    const categoryRaw = (opts?.categoryField ? obj[opts.categoryField] : undefined) ?? obj.category;
    const itemScope =
      obj.scope === 'agent' || obj.scope === 'user' ? obj.scope : opts?.scope;
    out.push({
      ...(idRaw !== undefined ? { id: String(idRaw) } : {}),
      content,
      ...(typeof scoreRaw === 'number' ? { score: scoreRaw } : {}),
      ...(typeof categoryRaw === 'string' ? { category: categoryRaw } : {}),
      ...(itemScope ? { scope: itemScope } : {}),
      provider: kind,
      ...(obj.metadata && typeof obj.metadata === 'object' ? { metadata: obj.metadata as Record<string, unknown> } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

function interpolateTemplate(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{([a-zA-Z0-9_]+)\}\}$/.exec(value.trim());
    if (exactMatch?.[1] && exactMatch[1] in vars) {
      return vars[exactMatch[1]];
    }
    return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, k: string) =>
      k in vars ? String(vars[k] ?? '') : '',
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateTemplate(item, vars));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateTemplate(v, vars);
    }
    return out;
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/*                               1. Mem0 Adapter                              */
/* -------------------------------------------------------------------------- */

class Mem0Adapter implements ExternalMemoryProviderAdapter {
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
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    try {
      const ownerKey = this.ownerKey(params.userId);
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
        return extractHitsFromArray(arr, this.kind, params.limit, {
          scope: includeAgent ? 'agent' : 'user',
        });
      };
      if (effScope === 'all') {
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
      return await runSearch(effScope === 'agent');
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

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    try {
      const ids: string[] = [];
      if (params.itemId && !params.itemId.startsWith('mem-')) {
        ids.push(params.itemId);
      } else if (params.content) {
        const hits = await this.recall({
          userId: params.userId,
          agentId: params.agentId,
          scope: params.scope,
          query: params.content,
          limit: 5,
          signal: params.signal,
        });
        const norm = params.content.toLowerCase().trim();
        for (const h of hits) {
          if (h.id && h.content.toLowerCase().trim() === norm) ids.push(h.id);
        }
      }
      let deleted = 0;
      for (const id of ids) {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v1/memories/${encodeURIComponent(id)}/`,
          method: 'DELETE',
          headers: this.headers(),
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.ok) deleted += 1;
      }
      return { ok: true, deleted };
    } catch {
      return { ok: false, deleted: 0 };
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
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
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

/* -------------------------------------------------------------------------- */
/*                            2. Supermemory Adapter                          */
/* -------------------------------------------------------------------------- */

class SupermemoryAdapter implements ExternalMemoryProviderAdapter {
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
    try {
      const ids: string[] = [];
      if (params.itemId && !params.itemId.startsWith('mem-')) {
        ids.push(params.itemId);
      } else if (params.content) {
        const hits = await this.recall({
          userId: params.userId,
          agentId: params.agentId,
          scope: params.scope,
          query: params.content,
          limit: 5,
          signal: params.signal,
        });
        const norm = params.content.toLowerCase().trim();
        for (const h of hits) {
          if (h.id && h.content.toLowerCase().trim() === norm) ids.push(h.id);
        }
      }
      let deleted = 0;
      for (const id of ids) {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v3/documents/${encodeURIComponent(id)}`,
          method: 'DELETE',
          headers: this.headers(),
          timeoutMs: this.config.timeoutMs,
          allowLocalhost: this.config.allowLocalhost,
          signal: params.signal,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (res.ok) deleted += 1;
      }
      return { ok: true, deleted };
    } catch {
      return { ok: false, deleted: 0 };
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

/* -------------------------------------------------------------------------- */
/*                               3. Honcho Adapter                            */
/* -------------------------------------------------------------------------- */

class HonchoAdapter implements ExternalMemoryProviderAdapter {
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

/* -------------------------------------------------------------------------- */
/*                             4. Hindsight Adapter                           */
/* -------------------------------------------------------------------------- */

class HindsightAdapter implements ExternalMemoryProviderAdapter {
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
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    try {
      const runRecall = async (peerScope: 'agent' | 'user', rawId: string): Promise<ExternalMemoryHit[]> => {
        const res = await safeJsonRequest({
          url: `${this.baseUrl}/v1/default/banks/${this.bankFor(peerScope, rawId)}/memories/recall`,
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
        return extractHitsFromArray(arr, this.kind, params.limit, { scope: peerScope });
      };
      if (effScope === 'all') {
        const [uHits, aHits] = await Promise.all([
          runRecall('user', params.userId),
          runRecall('agent', params.agentId),
        ]);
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
      const bank = this.bankFor(params.scope, params.scope === 'agent' ? params.agentId : params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/memories`,
        method: 'POST',
        headers: this.headers(),
        body: {
          items: params.items.map((it) => ({
            content: it.content,
            context: it.category,
            metadata: {
              source: 'rokbot',
              scope: params.scope,
              ...(it.title ? { title: it.title } : {}),
              ...(it.tags?.length ? { tags: it.tags } : {}),
            },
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

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    try {
      if (!params.itemId || params.itemId.startsWith('mem-')) return { ok: true, deleted: 0 };
      const bank = this.bankFor(params.scope, params.scope === 'agent' ? params.agentId : params.userId);
      const res = await safeJsonRequest({
        url: `${this.baseUrl}/v1/default/banks/${bank}/memories/${encodeURIComponent(params.itemId)}`,
        method: 'DELETE',
        headers: this.headers(),
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return { ok: res.ok, deleted: res.ok ? 1 : 0 };
    } catch {
      return { ok: false, deleted: 0 };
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

/* -------------------------------------------------------------------------- */
/*                       5. Custom HTTP Protocol Adapter                      */
/* -------------------------------------------------------------------------- */

class CustomHttpMemoryAdapter implements ExternalMemoryProviderAdapter {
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
    const custom = config.customEndpoints;
    this.endpoints = {
      health: custom?.health?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.health,
      prefetch: custom?.prefetch?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.prefetch,
      recall: custom?.recall?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.recall,
      retain: custom?.retain?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.retain,
      forget: custom?.forget?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.forget,
      syncTurn: custom?.syncTurn?.trim() || DEFAULT_CUSTOM_HTTP_ENDPOINTS.syncTurn,
    };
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
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      const deleted = Number((res.data as { deleted?: number } | null)?.deleted ?? (res.ok ? 1 : 0));
      return { ok: res.ok, deleted: Number.isFinite(deleted) ? deleted : 0 };
    } catch {
      return { ok: false, deleted: 0 };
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
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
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

/* -------------------------------------------------------------------------- */
/*                  6. Declarative Manifest Plugin Adapter                    */
/* -------------------------------------------------------------------------- */

class ManifestPluginMemoryAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'plugin';
  readonly label: string;
  private readonly baseUrl: string;
  private readonly scopePolicy: ExternalMemoryScopePolicy;

  constructor(
    private readonly pluginId: string,
    private readonly def: PluginMemoryProviderDef,
    private readonly config: ExternalMemoryProviderConfig,
    private readonly pluginConfig: Record<string, unknown>,
    private readonly apiKey: string | null,
    private readonly fetchImpl: FetchFn,
    private readonly lookupFn?: DnsLookupFn,
  ) {
    this.label =
      typeof def.name === 'string'
        ? def.name
        : def.name?.zh || def.name?.en || pluginId;
    const cfgUrl =
      typeof pluginConfig.baseUrl === 'string'
        ? pluginConfig.baseUrl
        : typeof pluginConfig.upstreamUrl === 'string'
          ? pluginConfig.upstreamUrl
          : '';
    this.baseUrl = resolveBaseUrl('plugin', config.baseUrl || cfgUrl, def.defaultBaseUrl);
    // Restrict to the intersection of config.scopePolicy and manifest scopeSupport
    const pluginScope = def.scopeSupport ?? 'both';
    if (pluginScope === 'agent_only' || pluginScope === 'user_only') {
      this.scopePolicy = pluginScope;
    } else {
      this.scopePolicy = config.scopePolicy ?? 'both';
    }
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      ...(this.def.headers ?? {}),
      ...(this.config.headers ?? {}),
    };
    const key =
      this.apiKey ||
      (typeof this.pluginConfig.apiKey === 'string' && this.pluginConfig.apiKey.trim()
        ? this.pluginConfig.apiKey.trim()
        : null);
    if (key && this.def.authPlacement !== 'none') {
      if (this.def.authPlacement === 'header' && this.def.authHeaderName) {
        h[this.def.authHeaderName] = `${this.def.authPrefix ?? ''}${key}`;
      } else {
        h.Authorization = `${this.def.authPrefix ?? 'Bearer '}${key}`;
      }
    }
    return h;
  }

  private buildUrl(ep: PluginMemoryProviderEndpointDef, vars: Record<string, unknown>): string {
    const rawPath = String(interpolateTemplate(ep.path, vars));
    const full = /^https?:\/\//i.test(rawPath)
      ? rawPath
      : `${this.baseUrl}${rawPath.startsWith('/') ? '' : '/'}${rawPath}`;
    if (!ep.queryParams || Object.keys(ep.queryParams).length === 0) return full;
    const u = new URL(full);
    for (const [k, v] of Object.entries(ep.queryParams)) {
      u.searchParams.set(k, String(interpolateTemplate(v, vars)));
    }
    return u.toString();
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    const ep = this.def.endpoints.health ?? this.def.endpoints.recall;
    if (!this.baseUrl && !/^https?:\/\//i.test(ep.path)) {
      return { ok: false, latencyMs: 0, detail: `Plugin "${this.pluginId}" requires a base URL` };
    }
    try {
      const vars = {
        userId: 'rokbot-healthcheck',
        agentId: 'rokbot-healthcheck',
        scope: 'user',
        namespace: this.config.namespace || 'rokbot',
        query: 'ping',
        limit: 1,
      };
      const method = ep.method ?? (this.def.endpoints.health ? 'GET' : 'POST');
      const body =
        method === 'GET' || method === 'DELETE'
          ? undefined
          : ep.bodyTemplate !== undefined
            ? interpolateTemplate(ep.bodyTemplate, vars)
            : { query: 'ping', limit: 1, namespace: vars.namespace };
      const res = await safeJsonRequest({
        url: this.buildUrl(ep, vars),
        method,
        headers: this.headers(),
        body,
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
        detail: res.ok ? `Connected to plugin ${this.label}` : `HTTP ${res.status}: ${res.text.slice(0, 160)}`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : 'Connection failed',
      };
    }
  }

  private async runSearchEp(
    ep: PluginMemoryProviderEndpointDef,
    params: Parameters<ExternalMemoryProviderAdapter['recall']>[0],
  ): Promise<ExternalMemoryHit[]> {
    const effScope = effectiveScopeForQuery(params.scope, this.scopePolicy);
    if (!effScope) return [];
    try {
      const vars = {
        userId: params.userId,
        agentId: params.agentId,
        scope: effScope,
        namespace: this.config.namespace || '',
        query: params.query,
        limit: params.limit,
      };
      const method = ep.method ?? 'POST';
      const body =
        method === 'GET' || method === 'DELETE'
          ? undefined
          : ep.bodyTemplate !== undefined
            ? interpolateTemplate(ep.bodyTemplate, vars)
            : vars;
      const res = await safeJsonRequest({
        url: this.buildUrl(ep, vars),
        method,
        headers: this.headers(),
        body,
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      if (!res.ok) return [];
      const rawArr = ep.resultsPath
        ? getByDotPath(res.data, ep.resultsPath)
        : Array.isArray(res.data)
          ? res.data
          : (res.data as { results?: unknown[]; items?: unknown[]; memories?: unknown[] } | null)?.results ??
            (res.data as { items?: unknown[] } | null)?.items ??
            (res.data as { memories?: unknown[] } | null)?.memories;
      if (!Array.isArray(rawArr)) return [];
      return extractHitsFromArray(rawArr, this.kind, params.limit, {
        contentField: ep.contentField,
        idField: ep.idField,
        scoreField: ep.scoreField,
        categoryField: ep.categoryField,
        scope: effScope === 'all' ? undefined : effScope,
      });
    } catch {
      return [];
    }
  }

  recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]) {
    return this.runSearchEp(this.def.endpoints.recall, params);
  }

  prefetch(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['prefetch']>>[0]) {
    return this.runSearchEp(this.def.endpoints.prefetch ?? this.def.endpoints.recall, params);
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    const ep = this.def.endpoints.retain;
    if (!ep || params.items.length === 0 || !scopeAllowedForWrite(params.scope, this.scopePolicy)) {
      return { ok: true, written: 0 };
    }
    try {
      const vars = {
        userId: params.userId,
        agentId: params.agentId,
        scope: params.scope,
        namespace: this.config.namespace || '',
        items: params.items,
        content: params.items.map((i) => i.content).join('\n'),
      };
      const method = ep.method ?? 'POST';
      const body = ep.bodyTemplate !== undefined ? interpolateTemplate(ep.bodyTemplate, vars) : vars;
      const res = await safeJsonRequest({
        url: this.buildUrl(ep, vars),
        method,
        headers: this.headers(),
        body,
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

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    const ep = this.def.endpoints.forget;
    if (!ep || !scopeAllowedForWrite(params.scope, this.scopePolicy)) return { ok: true, deleted: 0 };
    try {
      const vars = {
        userId: params.userId,
        agentId: params.agentId,
        scope: params.scope,
        namespace: this.config.namespace || '',
        itemId: params.itemId ?? '',
        content: params.content ?? '',
      };
      const method = ep.method ?? 'POST';
      const body =
        method === 'GET' || method === 'DELETE'
          ? undefined
          : ep.bodyTemplate !== undefined
            ? interpolateTemplate(ep.bodyTemplate, vars)
            : vars;
      const res = await safeJsonRequest({
        url: this.buildUrl(ep, vars),
        method,
        headers: this.headers(),
        body,
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return { ok: res.ok, deleted: res.ok ? 1 : 0 };
    } catch {
      return { ok: false, deleted: 0 };
    }
  }

  async syncTurn(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['syncTurn']>>[0]) {
    const ep = this.def.endpoints.syncTurn;
    if (!ep || !scopeAllowedForWrite(params.scope, this.scopePolicy)) return { ok: true };
    try {
      const vars = {
        userId: params.userId,
        agentId: params.agentId,
        scope: params.scope,
        namespace: this.config.namespace || '',
        userText: params.userText,
        assistantText: params.assistantText,
      };
      const method = ep.method ?? 'POST';
      const body = ep.bodyTemplate !== undefined ? interpolateTemplate(ep.bodyTemplate, vars) : vars;
      const res = await safeJsonRequest({
        url: this.buildUrl(ep, vars),
        method,
        headers: this.headers(),
        body,
        timeoutMs: this.config.timeoutMs,
        allowLocalhost: this.config.allowLocalhost,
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

/* -------------------------------------------------------------------------- */
/*                     7. MCP Memory Server Bridge Adapter                    */
/* -------------------------------------------------------------------------- */

function parseMcpToolOutputHits(
  output: unknown,
  limit: number,
  scope?: 'agent' | 'user',
): ExternalMemoryHit[] {
  const tryParseJson = (val: unknown): unknown => {
    if (typeof val !== 'string') return val;
    const t = val.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) return val;
    try {
      return JSON.parse(t);
    } catch {
      return val;
    }
  };
  const root = tryParseJson(output);
  if (typeof root === 'string') {
    const clean = root.trim();
    return clean ? [{ content: clean, provider: 'mcp', ...(scope ? { scope } : {}) }] : [];
  }
  if (Array.isArray(root)) {
    return extractHitsFromArray(root, 'mcp', limit, { scope });
  }
  if (root && typeof root === 'object') {
    const obj = root as Record<string, unknown>;
    if (Array.isArray(obj.content)) {
      // Standard MCP tool response shape: { content: [{ type: 'text', text: '...' }] }
      const textParts: string[] = [];
      for (const c of obj.content) {
        if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
          textParts.push((c as { text: string }).text);
        }
      }
      if (textParts.length > 0) {
        return parseMcpToolOutputHits(textParts.join('\n'), limit, scope);
      }
    }
    const candidate = obj.results ?? obj.items ?? obj.memories ?? obj.entities ?? obj.relations ?? obj.nodes;
    if (Array.isArray(candidate)) {
      return extractHitsFromArray(candidate, 'mcp', limit, { scope });
    }
    if (typeof obj.text === 'string' && obj.text.trim()) {
      return [{ content: obj.text.trim(), provider: 'mcp', ...(scope ? { scope } : {}) }];
    }
    if (typeof obj.memory === 'string' && obj.memory.trim()) {
      return [{ content: obj.memory.trim(), provider: 'mcp', ...(scope ? { scope } : {}) }];
    }
  }
  return [];
}

class McpMemoryAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'mcp';
  readonly label: string;

  constructor(
    private readonly connectorId: string,
    private readonly config: ExternalMemoryProviderConfig,
    private readonly connectors: ConnectorsManager,
    private readonly caller?: { userId?: string; role?: 'admin' | 'member' },
  ) {
    const conn = connectors.getConnector(connectorId);
    this.label = conn?.name ? `MCP: ${conn.name}` : `MCP: ${connectorId}`;
  }

  private resolveTool(kind: 'recall' | 'retain' | 'forget' | 'prefetch'): {
    name: string;
    schemaProps: Record<string, unknown>;
  } | null {
    const conn = this.connectors.getConnector(this.connectorId);
    if (!conn || !conn.enabled) return null;
    const tools = conn.tools ?? [];
    const configured = this.config.mcpTools?.[kind]?.trim();
    if (configured) {
      const exact = tools.find((t) => t.name === configured);
      const props = (exact?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      return { name: configured, schemaProps: props };
    }
    const fallbackKind = kind === 'prefetch' ? 'recall' : kind;
    const fallbackName = fallbackKind === 'recall' ? this.config.mcpTools?.recall?.trim() : '';
    if (fallbackName) {
      const exact = tools.find((t) => t.name === fallbackName);
      const props = (exact?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      return { name: fallbackName, schemaProps: props };
    }
    const matchRe =
      fallbackKind === 'recall'
        ? /(?:search|recall|query|read_graph|find_memor|list_memor)/i
        : fallbackKind === 'retain'
          ? /(?:add_memor|create_entit|add_observ|retain|store|save_memor|remember)/i
          : /(?:delete_memor|delete_entit|remove_memor|forget)/i;
    const matched = tools.find((t) => matchRe.test(t.name));
    if (!matched) return null;
    const props = (matched.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    return { name: matched.name, schemaProps: props };
  }

  private buildScopedArgs(
    schemaProps: Record<string, unknown>,
    base: Record<string, unknown>,
  ): Record<string, unknown> {
    const propKeys = Object.keys(schemaProps);
    if (propKeys.length === 0) return base;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(base)) {
      if (v !== undefined && propKeys.includes(k)) out[k] = v;
    }
    if ('q' in schemaProps && !('q' in out) && typeof base.query === 'string') out.q = base.query;
    if ('text' in schemaProps && !('text' in out) && typeof base.content === 'string') out.text = base.content;
    if ('memory' in schemaProps && !('memory' in out) && typeof base.content === 'string') out.memory = base.content;
    if ('agent_id' in schemaProps && !('agent_id' in out) && base.scope === 'agent') out.agent_id = base.agentId;
    if ('user_id' in schemaProps && !('user_id' in out) && typeof base.userId === 'string') out.user_id = base.userId;
    if ('id' in schemaProps && !('id' in out) && typeof base.itemId === 'string') out.id = base.itemId;
    if ('observations' in schemaProps && !('observations' in out) && Array.isArray(base.items)) {
      out.observations = base.items;
    }
    return Object.keys(out).length > 0 ? out : base;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    const conn = this.connectors.getConnector(this.connectorId);
    if (!conn) return { ok: false, latencyMs: 0, detail: `MCP connector not found: ${this.connectorId}` };
    if (!conn.enabled) return { ok: false, latencyMs: 0, detail: `MCP connector is disabled: ${conn.name}` };
    const tool = this.resolveTool('recall');
    if (!tool) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: `No recall tool found on "${conn.name}". Specify mcpTools.recall explicitly.`,
      };
    }
    try {
      const res = await this.connectors.executeTool(
        this.connectorId,
        tool.name,
        this.buildScopedArgs(tool.schemaProps, { query: 'ping', limit: 1 }),
        this.caller,
        combinedSignal(this.config.timeoutMs, signal),
      );
      return {
        ok: !res.isError,
        latencyMs: Date.now() - t0,
        detail: res.isError
          ? `Tool ${tool.name} returned error`
          : `Connected to MCP "${conn.name}" (recall tool: ${tool.name})`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : 'MCP connection test failed',
      };
    }
  }

  private async runSearch(
    kind: 'recall' | 'prefetch',
    params: Parameters<ExternalMemoryProviderAdapter['recall']>[0],
  ): Promise<ExternalMemoryHit[]> {
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    const tool = this.resolveTool(kind);
    if (!tool) return [];
    try {
      const args = this.buildScopedArgs(tool.schemaProps, {
        query: params.query,
        limit: params.limit,
        scope: effScope,
        userId: params.userId,
        agentId: params.agentId,
        namespace: this.config.namespace || undefined,
      });
      const res = await this.connectors.executeTool(
        this.connectorId,
        tool.name,
        args,
        this.caller,
        combinedSignal(this.config.timeoutMs, params.signal),
      );
      if (res.isError) return [];
      return parseMcpToolOutputHits(res.output, params.limit, effScope === 'all' ? undefined : effScope);
    } catch {
      return [];
    }
  }

  recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]) {
    return this.runSearch('recall', params);
  }

  prefetch(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['prefetch']>>[0]) {
    return this.runSearch('prefetch', params);
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0 || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true, written: 0 };
    }
    const tool = this.resolveTool('retain');
    if (!tool) return { ok: false, written: 0 };
    try {
      const nsPrefix = this.config.namespace ? `[${this.config.namespace}:${params.scope}] ` : '';
      let written = 0;
      for (const item of params.items.slice(0, 8)) {
        const args = this.buildScopedArgs(tool.schemaProps, {
          content: `${nsPrefix}${item.content}`,
          category: item.category,
          scope: params.scope,
          userId: params.userId,
          agentId: params.agentId,
          namespace: this.config.namespace || undefined,
          items: [{ entityName: `${params.scope}:${params.scope === 'agent' ? params.agentId : params.userId}`, contents: [item.content] }],
        });
        const res = await this.connectors.executeTool(
          this.connectorId,
          tool.name,
          args,
          this.caller,
          combinedSignal(this.config.timeoutMs, params.signal),
        );
        if (!res.isError) written += 1;
      }
      return { ok: written > 0, written };
    } catch {
      return { ok: false, written: 0 };
    }
  }

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    const tool = this.resolveTool('forget');
    if (!tool) return { ok: false, deleted: 0 };
    try {
      const args = this.buildScopedArgs(tool.schemaProps, {
        itemId: params.itemId,
        content: params.content,
        scope: params.scope,
        userId: params.userId,
        agentId: params.agentId,
        namespace: this.config.namespace || undefined,
      });
      const res = await this.connectors.executeTool(
        this.connectorId,
        tool.name,
        args,
        this.caller,
        combinedSignal(this.config.timeoutMs, params.signal),
      );
      return { ok: !res.isError, deleted: res.isError ? 0 : 1 };
    } catch {
      return { ok: false, deleted: 0 };
    }
  }
}

/* -------------------------------------------------------------------------- */
/*                              Provider Factory                              */
/* -------------------------------------------------------------------------- */

export function createExternalMemoryProvider(
  config: ExternalMemoryProviderConfig,
  apiKey: string | null,
  fetchImplOrOpts: FetchFn | CreateExternalMemoryProviderOptions = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): ExternalMemoryProviderAdapter | null {
  const opts: CreateExternalMemoryProviderOptions =
    typeof fetchImplOrOpts === 'function'
      ? { fetchImpl: fetchImplOrOpts, lookupFn }
      : fetchImplOrOpts;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const resolvedLookup = opts.lookupFn ?? lookupFn;

  switch (config.provider) {
    case 'mem0':
      return new Mem0Adapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'supermemory':
      return new SupermemoryAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'honcho':
      return new HonchoAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'hindsight':
      return new HindsightAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'http_custom':
      return new CustomHttpMemoryAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'plugin': {
      if (!config.pluginId || !opts.pluginEngine) return null;
      const found = opts.pluginEngine.getMemoryProviderPlugin(config.pluginId);
      if (!found) return null;
      return new ManifestPluginMemoryAdapter(
        found.plugin.id,
        found.def,
        config,
        found.plugin.config,
        apiKey,
        fetchImpl,
        resolvedLookup,
      );
    }
    case 'mcp': {
      if (!config.mcpConnectorId || !opts.connectorsManager) return null;
      return new McpMemoryAdapter(config.mcpConnectorId, config, opts.connectorsManager, opts.caller);
    }
    case 'none':
    default:
      return null;
  }
}
