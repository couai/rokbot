import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind, ExternalMemoryScopePolicy } from '@rokbot/protocol';
import type { PluginMemoryProviderDef, PluginMemoryProviderEndpointDef } from '../../../plugins/types.js';
import type { DnsLookupFn } from '../../../util/ssrf.js';
import { resolveBaseUrl } from './config.js';
import { scopeAllowedForWrite } from './persistence.js';
import { effectiveScopeForQuery, extractHitsFromArray } from './recall.js';
import { errorTagFromException, safeJsonRequest, type FetchFn } from './transport.js';
import type { ExternalMemoryHit, ExternalMemoryProviderAdapter } from './types.js';

const BLOCKED_DOT_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath) return obj;
  let cur: unknown = obj;
  for (const part of dotPath.split('.')) {
    if (!part) continue;
    if (BLOCKED_DOT_PATH_KEYS.has(part)) return undefined;
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function interpolatePathTemplate(pathTemplate: string, vars: Record<string, unknown>): string {
  return pathTemplate.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? encodeURIComponent(String(vars[k] ?? '')) : '',
  );
}

function interpolateTemplate(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{([a-zA-Z0-9_]+)\}\}$/.exec(value.trim());
    if (exactMatch?.[1] && Object.prototype.hasOwnProperty.call(vars, exactMatch[1])) {
      return vars[exactMatch[1]];
    }
    return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, k: string) =>
      Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k] ?? '') : '',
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

export class ManifestPluginMemoryAdapter implements ExternalMemoryProviderAdapter {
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
    const rawPath = interpolatePathTemplate(ep.path, vars);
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
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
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
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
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
        allowPrivateNetworks: Boolean(this.config.allowPrivateNetworks),
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        lookupFn: this.lookupFn,
      });
      return {
        ok: res.ok,
        deleted: res.ok ? 1 : 0,
        ...(!res.ok ? { statusCode: res.status } : {}),
      };
    } catch (err) {
      return { ok: false, deleted: 0, error: errorTagFromException(err) };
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
