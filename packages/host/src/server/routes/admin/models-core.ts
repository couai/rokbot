import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseBuffer,
  readBoundedResponseText,
} from '../../../util/ssrf.js';
import type { EffortLevel } from '@rokbot/protocol';
import { resolveModelCapabilities } from '../../../kernel/providers/model-policy.js';

import { getModelsDevCatalogMeta, resolveModelReference, syncModelsDevCatalog } from '../../../kernel/model-pricing.js';

import { mergeProviderHeaders, resolveCommonProviderDefaultHeaders } from '../../../kernel/provider-catalog.js';

import { ModelModality } from '@rokbot/protocol';
import { classifyModelModality } from '../../../kernel/model-catalog.js';
import { createDedicatedDecisionProvider, detectDecisionProviderKind } from '../../../kernel/providers/index.js';

import { ProviderError, type FetchLike } from '../../../kernel/providers/types.js';

import { badRequest, forbidden, notFound, readJson, sendJson } from '../../../util/http.js';
import type { HotReloadScope } from '../../hot-reload.js';
import { clearExternalServiceConfigCache } from '../../external-services.js';
import { deriveMediaEndpointForProvider, detectMediaProviderKind, getOriginOrCleanBase, normalizeMediaConfig, redactMediaConfig, resolveMediaSectionFromModelProvider } from '../../admin-media-config.js';
import { getMediaProviderDescriptor } from '../../media-provider-registry.js';
import { resolveActiveProviderCredentials } from '../../../kernel/router.js';

import { syncBoundMediaFromModelConfig, syncMediaFilesFromAdminConfig } from './media-helpers.js';
import type { AdminRouteContext } from './context.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_PROVIDER_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PROBE_ERROR_BYTES = 64 * 1024;
const MAX_ICON_HTML_BYTES = 64 * 1024;

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init) => {
    const res = await fetchFn(target, { ...init, redirect: 'error' });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Redirects are not allowed (HTTP ${res.status})`);
    }
    return res;
  };
}

async function resolveSafeProviderProbeTarget(
  rawUrl: string,
  rawFetchFn: FetchLike,
  hasMockFetch: boolean,
  fieldName = 'baseUrl',
  opts: { allowLocalhost?: boolean; allowPrivate?: boolean } = {},
): Promise<{ url: URL; fetchFn: FetchLike }> {
  const allowLocalhost = Boolean(opts.allowLocalhost);
  const allowPrivate = Boolean(opts.allowPrivate);
  let parsed: URL;
  try {
    parsed = assertSafeEndpointUrlSync(rawUrl, allowLocalhost, allowPrivate);
  } catch (err) {
    const msg = err instanceof Error ? err.message : `Invalid ${fieldName}`;
    if (/SSRF blocked/i.test(msg)) throw forbidden(msg);
    throw badRequest(msg);
  }
  if (parsed.username || parsed.password) {
    throw badRequest(`${fieldName} must not contain credentials`);
  }
  let addresses: LookupAddress[] = [];
  if (!hasMockFetch || dns.lookup !== NATIVE_DNS_LOOKUP) {
    try {
      const checked = await assertSafeFetchAddresses(rawUrl, allowLocalhost, undefined, allowPrivate);
      parsed = checked.url;
      addresses = checked.addresses;
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Blocked ${fieldName}`;
      if (/SSRF blocked/i.test(msg)) throw forbidden(msg);
      throw badRequest(msg);
    }
  }
  const fetchFn: FetchLike = hasMockFetch
    ? wrapNoRedirectFetch(rawFetchFn)
    : (createPinnedFetch(addresses) as FetchLike);
  return { url: parsed, fetchFn };
}

export async function handleAdminModelsCoreRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, deps } = ctx;

  if (sub === '/model' && method === 'GET') {
    const resp = deps.router.getPublicResponse(true);
    sendJson(res, 200, {
      ...resp,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
    });
    return true;
  }

  if (sub === '/model' && method === 'PUT') {
    const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
    const updated = deps.router.updateConfig(body, Boolean(body.migrateLegacyRouting));
    syncBoundMediaFromModelConfig(deps.db);
    const reloaded = deps.hotReloadConfig?.('models');
    const omitCatalog = url.searchParams.get('omitCatalog') === '1';
    sendJson(res, 200, {
      ...updated,
      ...(!omitCatalog ? { syncedCatalogs: deps.router.getSyncedCatalogV2() } : {}),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/pricing/status' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      meta: getModelsDevCatalogMeta(deps.db.dataDir),
    });
    return true;
  }

  if (sub === '/model/pricing/sync' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const fetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const result = await syncModelsDevCatalog(deps.db.dataDir, {
      fetchImpl: fetchFn as typeof fetch,
      force: body.force !== false,
    });
    if (result.ok) {
      deps.router.refreshExportedUsagePrices();
    }
    const resp = deps.router.getPublicResponse(true);
    sendJson(res, 200, {
      ok: result.ok,
      ...(result.error ? { error: result.error } : {}),
      meta: result.meta,
      config: resp.config,
      pricingCatalogMeta: resp.pricingCatalogMeta,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
    });
    return true;
  }

  if (sub === '/model/pricing/lookup' && method === 'GET') {
    const modelId = (url.searchParams.get('model') ?? '').trim();
    const providerId = (url.searchParams.get('providerId') ?? '').trim() || undefined;
    if (!modelId) throw badRequest('model is required');
    const { config } = deps.router.getPublicResponse(true);
    const provider = providerId ? config.providers.find((p) => p.id === providerId) : undefined;
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    const ref = resolveModelReference(modelId, {
      dataDir: deps.db.dataDir,
      providerId,
      provider,
      syncedCatalogs,
    });
    sendJson(res, 200, {
      ok: true,
      model: modelId,
      pricing: ref.pricing ?? null,
      contextWindowTokens: ref.contextWindowTokens ?? null,
      maxOutputTokens: ref.maxOutputTokens ?? null,
      source: ref.source ?? null,
    });
    return true;
  }

  const patchProfileMatch = /^\/model\/profiles\/([^/]+)$/.exec(sub);
  if (patchProfileMatch && method === 'PATCH') {
    const profileId = decodeURIComponent(patchProfileMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const patch: Parameters<typeof deps.router.updateProfileQuick>[1] = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (body.contextWindowTokens === null || typeof body.contextWindowTokens === 'number') {
      patch.contextWindowTokens = body.contextWindowTokens;
    }
    if (body.summaryThresholdTokens === null || typeof body.summaryThresholdTokens === 'number') {
      patch.summaryThresholdTokens = body.summaryThresholdTokens;
    }
    if (body.contextMode === 'inherit' || body.contextMode === 'auto' || body.contextMode === 'manual') {
      patch.contextMode = body.contextMode;
    }
    if (body.resetPricing === true || body.pricing === null) {
      patch.resetPricing = true;
    } else if (body.pricing && typeof body.pricing === 'object' && !Array.isArray(body.pricing)) {
      const po = body.pricing as Record<string, unknown>;
      patch.pricing = {
        input: Number(po.input),
        output: Number(po.output),
        ...(typeof po.cacheRead === 'number' ? { cacheRead: po.cacheRead } : {}),
        ...(typeof po.cacheWrite === 'number' ? { cacheWrite: po.cacheWrite } : {}),
        currency: po.currency === 'CNY' ? 'CNY' : 'USD',
        source: 'custom',
      };
    }
    const { profile, response } = deps.router.updateProfileQuick(profileId, patch);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...response,
      profile,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/compaction-defaults' && method === 'PATCH') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const patch: { mode?: 'auto' | 'manual' | null; thresholdTokens?: number | null } = {};
    if (body.mode === null) patch.mode = null;
    else if (body.mode === 'auto' || body.mode === 'manual') patch.mode = body.mode;
    else if (body.mode !== undefined) throw badRequest('mode must be auto or manual');
    if (body.thresholdTokens === null) patch.thresholdTokens = null;
    else if (typeof body.thresholdTokens === 'number' && Number.isInteger(body.thresholdTokens) && body.thresholdTokens >= 0) {
      patch.thresholdTokens = body.thresholdTokens;
    } else if (body.thresholdTokens !== undefined) {
      throw badRequest('thresholdTokens must be a non-negative integer');
    }
    const response = deps.router.updateCompactionDefaults(patch);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...response,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/catalog' && method === 'POST') {
    await readJson(req, 32 * 1024);
    sendJson(res, 200, deps.router.listCatalog());
    return true;
  }

  if (sub === '/model/sync' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.router.syncCatalog({
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      apiFormat:
        body.apiFormat === 'openai' || body.apiFormat === 'openai-responses' || body.apiFormat === 'anthropic'
          ? body.apiFormat
          : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      autoImportChatProfiles: Boolean(body.autoImportChatProfiles),
    });
    if (result.profilesUpdated) {
      deps.hotReloadConfig?.('models');
    }
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    sendJson(res, 200, {
      ...result,
      syncedCatalog: result.providerId ? (syncedCatalogs[result.providerId] ?? null) : null,
      ...(result.profilesUpdated ? { config: deps.router.getPublicResponse(true).config } : {}),
    });
    return true;
  }

  if (sub === '/model/providers/detect-protocol' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const rawFetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const hasMockFetch = Boolean(deps.fetchImpl && deps.fetchImpl !== NATIVE_FETCH);
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (!rawBaseUrl) throw badRequest('baseUrl is required');
    const cleanBase = rawBaseUrl.replace(/\/+$/, '');
    const { fetchFn } = await resolveSafeProviderProbeTarget(cleanBase, rawFetchFn, hasMockFetch, 'baseUrl', {
      allowLocalhost: true,
      allowPrivate: true,
    });
    const baseNoV1 = cleanBase.replace(/\/v1$/i, '');
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const storedProv = providerId
      ? deps.db.getModelConfigRow().config.providers.find((p) => p.id === providerId)
      : undefined;
    const apiKey =
      (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim().replace(/^bearer\s+/i, '').trim() : '') ||
      (storedProv ? resolveActiveProviderCredentials(storedProv).apiKey : '') ||
      '';
    const defaultHdrs = resolveCommonProviderDefaultHeaders(cleanBase);
    if (cleanBase.toLowerCase().includes('openrouter.ai')) {
      defaultHdrs['HTTP-Referer'] ??= 'https://rokbot.dev';
      defaultHdrs['X-Title'] ??= 'RokBot';
    }
    const bodyHeaders: Record<string, string> = {};
    if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
      for (const [hk, hv] of Object.entries(body.headers as Record<string, unknown>)) {
        const k = hk.trim();
        const v = String(hv ?? '').trim();
        if (k && v && !/[\r\n]/.test(k) && !/[\r\n]/.test(v)) bodyHeaders[k] = v;
      }
    }
    const extraHeaders = mergeProviderHeaders(defaultHdrs, bodyHeaders);

    // 1. Discover models from /models if available
    let discoveredModels: string[] = [];
    try {
      const mHeaders: Record<string, string> = { Accept: 'application/json', ...extraHeaders };
      if (apiKey) mHeaders.Authorization = `Bearer ${apiKey}`;
      const mr = await fetchFn(`${cleanBase}/models`, {
        method: 'GET',
        headers: mHeaders,
        signal: AbortSignal.timeout(5000),
      });
      if (mr.ok) {
        const { text: modelsText } = await readBoundedResponseText(mr, MAX_PROVIDER_JSON_BYTES, {
          throwOnExceed: true,
          label: 'Provider models response',
        });
        const mj = JSON.parse(modelsText) as { data?: Array<{ id?: unknown }>; models?: Array<{ id?: unknown } | string> };
        const arr = Array.isArray(mj.data) ? mj.data : Array.isArray(mj.models) ? mj.models : [];
        discoveredModels = arr
          .map((x) => (typeof x === 'string' ? x : String(x?.id ?? '')))
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 200);
      } else {
        await mr.body?.cancel?.().catch(() => {});
      }
    } catch {
      // non-fatal
    }

    const probeModel =
      (typeof body.model === 'string' && body.model.trim()) ||
      discoveredModels[0] ||
      'gpt-4o-mini';

    const probeOne = async (
      format: 'openai' | 'openai-responses' | 'anthropic',
      url: string,
      headers: Record<string, string>,
      payload: unknown,
    ) => {
      const t0 = Date.now();
      try {
        const r = await fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...extraHeaders, ...headers },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(6000),
        });
        const latencyMs = Date.now() - t0;
        let snippet = '';
        if (r.ok) {
          await r.body?.cancel?.().catch(() => {});
        } else {
          const { text } = await readBoundedResponseText(r, MAX_PROBE_ERROR_BYTES).catch(() => ({ text: '' }));
          snippet = text.replace(/\s+/g, ' ').trim().slice(0, 140);
        }
        const modelErrHint = r.status === 400 && /model|not found|does not exist|unsupported/i.test(snippet);
        return { format, ok: r.ok, status: r.status, latencyMs, modelErrHint, ...(snippet ? { error: snippet } : {}) };
      } catch (err) {
        return {
          format,
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          modelErrHint: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const results = await Promise.all([
      probeOne(
        'openai',
        `${cleanBase}/chat/completions`,
        apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        { model: probeModel, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false },
      ),
      probeOne(
        'openai-responses',
        `${cleanBase}/responses`,
        apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        { model: probeModel, input: 'hi', max_output_tokens: 16, stream: false },
      ),
      probeOne(
        'anthropic',
        `${baseNoV1}/v1/messages`,
        {
          'anthropic-version': '2023-06-01',
          ...(apiKey ? { 'x-api-key': apiKey, ...(cleanBase.toLowerCase().includes('openrouter.ai') ? { Authorization: `Bearer ${apiKey}` } : {}) } : {}),
        },
        { model: probeModel, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] },
      ),
    ]);

    const exactHit = results.find((r) => r.ok);
    const hintHit = !exactHit ? results.find((r) => r.modelErrHint) : undefined;
    const detectedFormat = exactHit?.format ?? hintHit?.format ?? null;

    sendJson(res, 200, {
      ok: Boolean(detectedFormat),
      detectedFormat,
      probeModel,
      results,
      discoveredModels,
    });
    return true;
  }

  if (sub === '/model/providers/test-models' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const rawFetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const hasMockFetch = Boolean(deps.fetchImpl && deps.fetchImpl !== NATIVE_FETCH);
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (!rawBaseUrl) throw badRequest('baseUrl is required');
    const cleanBase = rawBaseUrl.replace(/\/+$/, '');
    const { fetchFn } = await resolveSafeProviderProbeTarget(cleanBase, rawFetchFn, hasMockFetch, 'baseUrl', {
      allowLocalhost: true,
      allowPrivate: true,
    });
    const baseNoV1 = cleanBase.replace(/\/v1$/i, '');
    const rawFmt = String(body.apiFormat ?? 'openai').trim();
    const apiFormat: 'openai' | 'openai-responses' | 'anthropic' =
      rawFmt === 'openai-responses' || rawFmt === 'anthropic' ? rawFmt : 'openai';
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const storedProv = providerId
      ? deps.db.getModelConfigRow().config.providers.find((p) => p.id === providerId)
      : undefined;
    const apiKey =
      (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim().replace(/^bearer\s+/i, '').trim() : '') ||
      (storedProv ? resolveActiveProviderCredentials(storedProv).apiKey : '') ||
      '';
    const defaultHdrs = resolveCommonProviderDefaultHeaders(cleanBase);
    if (cleanBase.toLowerCase().includes('openrouter.ai')) {
      defaultHdrs['HTTP-Referer'] ??= 'https://rokbot.dev';
      defaultHdrs['X-Title'] ??= 'RokBot';
    }
    const bodyHeaders: Record<string, string> = {};
    if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
      for (const [hk, hv] of Object.entries(body.headers as Record<string, unknown>)) {
        const k = hk.trim();
        const v = String(hv ?? '').trim();
        if (k && v && !/[\r\n]/.test(k) && !/[\r\n]/.test(v)) bodyHeaders[k] = v;
      }
    }
    const extraHeaders = mergeProviderHeaders(defaultHdrs, bodyHeaders);
    const mergedExtraEndpoints: Record<string, string> = { ...(storedProv?.extraEndpoints ?? {}) };
    if (body.extraEndpoints && typeof body.extraEndpoints === 'object' && !Array.isArray(body.extraEndpoints)) {
      for (const [ek, ev] of Object.entries(body.extraEndpoints as Record<string, unknown>)) {
        const v = typeof ev === 'string' ? ev.trim() : '';
        if (v) mergedExtraEndpoints[ek] = v;
      }
    }
    let decisionFetchFn = fetchFn;
    if (mergedExtraEndpoints.decision) {
      ({ fetchFn: decisionFetchFn } = await resolveSafeProviderProbeTarget(
        mergedExtraEndpoints.decision,
        rawFetchFn,
        hasMockFetch,
        'extraEndpoints.decision',
      ));
    }
    const rawModels = Array.isArray(body.models) ? body.models.map((m) => String(m ?? '').trim()).filter(Boolean) : [];
    const models = Array.from(new Set(rawModels)).slice(0, 20);
    if (models.length === 0) throw badRequest('models must contain at least 1 model id');

    const testOne = async (model: string) => {
      const t0 = Date.now();
      const decisionKind = detectDecisionProviderKind(
        {
          apiFormat,
          baseUrl: cleanBase,
          oauthProviderId: storedProv?.oauthProviderId,
          extraEndpoints: mergedExtraEndpoints,
        },
        model,
      );
      if (decisionKind !== 'chat-classifier' || classifyModelModality(model) === 'decision') {
        if (decisionKind !== 'chat-classifier') {
          const epOverride = mergedExtraEndpoints.decision;
          const decisionProv = createDedicatedDecisionProvider(
            decisionKind,
            {
              id: providerId || 'inline-test',
              model,
              baseUrl: cleanBase,
              ...(apiKey ? { apiKey } : {}),
              ...(Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
              ...(epOverride ? { endpointUrl: epOverride } : {}),
            },
            decisionFetchFn,
          );
          try {
            await decisionProv.decide({
              instruction: 'Connectivity check. Reply OK.',
              input: 'Health check ping',
              candidates: ['OK', 'FAIL'],
              timeoutMs: 12_000,
            });
            return { model, ok: true, status: 200, latencyMs: Date.now() - t0 };
          } catch (err) {
            const st = err instanceof ProviderError && err.status !== null ? err.status : 0;
            const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim().slice(0, 140);
            return { model, ok: false, status: st, latencyMs: Date.now() - t0, error: msg || 'Decision check failed' };
          }
        }
      }
      let targetUrl = `${cleanBase}/chat/completions`;
      let headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
      let payload: unknown = { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false };
      if (apiFormat === 'openai-responses') {
        targetUrl = `${cleanBase}/responses`;
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        payload = { model, input: 'hi', max_output_tokens: 16, stream: false };
      } else if (apiFormat === 'anthropic') {
        targetUrl = `${baseNoV1}/v1/messages`;
        headers['anthropic-version'] = '2023-06-01';
        if (apiKey) {
          headers['x-api-key'] = apiKey;
          if (cleanBase.toLowerCase().includes('openrouter.ai')) {
            headers.Authorization = `Bearer ${apiKey}`;
          }
        }
        payload = { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
      } else if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      try {
        const r = await fetchFn(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12_000),
        });
        const latencyMs = Date.now() - t0;
        if (r.ok) {
          await r.body?.cancel?.().catch(() => {});
          return { model, ok: true, status: r.status, latencyMs };
        }
        const { text } = await readBoundedResponseText(r, MAX_PROBE_ERROR_BYTES).catch(() => ({ text: '' }));
        const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 140);
        return { model, ok: false, status: r.status, latencyMs, error: snippet || `HTTP ${r.status}` };
      } catch (err) {
        return {
          model,
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const results: Array<{ model: string; ok: boolean; status: number; latencyMs: number; error?: string }> = [];
    for (let i = 0; i < models.length; i += 3) {
      const batch = await Promise.all(models.slice(i, i + 3).map(testOne));
      results.push(...batch);
    }
    sendJson(res, 200, { ok: true, results });
    return true;
  }

  if (sub === '/model/providers/fetch-icon' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawFetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const hasMockFetch = Boolean(deps.fetchImpl && deps.fetchImpl !== NATIVE_FETCH);
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      sendJson(res, 200, { ok: false, error: 'Invalid baseUrl' });
      return true;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      sendJson(res, 200, { ok: false, error: 'Only http/https URLs are supported' });
      return true;
    }
    if (parsed.username || parsed.password) {
      sendJson(res, 200, { ok: false, error: 'URL credentials are not allowed' });
      return true;
    }
    const resolveIconTargetFetch = async (candidate: URL): Promise<FetchLike | null> => {
      if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return null;
      if (candidate.username || candidate.password) return null;
      try {
        assertSafeEndpointUrlSync(candidate.toString(), false);
        let addresses: LookupAddress[] = [];
        if (!hasMockFetch || dns.lookup !== NATIVE_DNS_LOOKUP) {
          const checked = await assertSafeFetchAddresses(candidate.toString(), false);
          addresses = checked.addresses;
        }
        return hasMockFetch
          ? wrapNoRedirectFetch(rawFetchFn)
          : (createPinnedFetch(addresses) as FetchLike);
      } catch {
        return null;
      }
    };
    const baseFetchFn = await resolveIconTargetFetch(parsed);
    if (!baseFetchFn) {
      sendJson(res, 200, { ok: false, error: 'Private or local hostnames are blocked' });
      return true;
    }

    const MAX_ICON_BYTES = 48 * 1024;
    const tryIconUrl = async (iconUrl: string): Promise<{ dataUrl: string; sourceUrl: string } | null> => {
      try {
        const iu = new URL(iconUrl);
        if (iu.protocol !== 'http:' && iu.protocol !== 'https:') return null;
        if (iu.username || iu.password) return null;
        const targetFetchFn = iu.hostname === parsed.hostname ? baseFetchFn : await resolveIconTargetFetch(iu);
        if (!targetFetchFn) return null;
        const r = await targetFetchFn(iu.toString(), { method: 'GET', signal: AbortSignal.timeout(5000) });
        if (!r.ok) {
          await r.body?.cancel?.().catch(() => {});
          return null;
        }
        const ct = (r.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase();
        const { buffer: buf } = await readBoundedResponseBuffer(r, MAX_ICON_BYTES, {
          throwOnExceed: true,
          label: 'Provider icon',
        });
        if (buf.length === 0) return null;
        const isImgCt = ct.startsWith('image/') || ct === 'image/x-icon';
        const looksPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const looksIco = buf.length >= 4 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0;
        const looksSvg = buf.subarray(0, 128).toString('utf8').toLowerCase().includes('<svg');
        const looksJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
        if (!isImgCt && !looksPng && !looksIco && !looksSvg && !looksJpg) return null;
        const mime = isImgCt
          ? ct
          : looksSvg
            ? 'image/svg+xml'
            : looksPng
              ? 'image/png'
              : looksJpg
                ? 'image/jpeg'
                : 'image/x-icon';
        return { dataUrl: `data:${mime};base64,${buf.toString('base64')}`, sourceUrl: iu.toString() };
      } catch {
        return null;
      }
    };

    const candidates = [
      `${parsed.origin}/favicon.svg`,
      `${parsed.origin}/apple-touch-icon.png`,
      `${parsed.origin}/favicon.ico`,
    ];
    for (const c of candidates) {
      const hit = await tryIconUrl(c);
      if (hit) {
        sendJson(res, 200, { ok: true, ...hit });
        return true;
      }
    }
    try {
      const htmlResp = await baseFetchFn(parsed.origin, { method: 'GET', signal: AbortSignal.timeout(5000) });
      if (htmlResp.ok) {
        const { text: html } = await readBoundedResponseText(htmlResp, MAX_ICON_HTML_BYTES);
        const m = /<link[^>]*rel=["'][^"']*icon[^"']*["'][^>]*href=["']([^"']+)["']/i.exec(html) ||
          /<link[^>]*href=["']([^"']+)["'][^>]*rel=["'][^"']*icon[^"']*["']/i.exec(html);
        if (m?.[1]) {
          const hit = await tryIconUrl(new URL(m[1], parsed.origin).toString());
          if (hit) {
            sendJson(res, 200, { ok: true, ...hit });
            return true;
          }
        }
      } else {
        await htmlResp.body?.cancel?.().catch(() => {});
      }
    } catch {
      // ignore fallback HTML fetch error
    }
    sendJson(res, 200, { ok: false, error: 'No favicon found at origin' });
    return true;
  }

  const provCreditsMatch = /^\/model\/providers\/([^/]+)\/credits$/.exec(sub);
  if (provCreditsMatch && method === 'POST') {
    const providerId = decodeURIComponent(provCreditsMatch[1]!);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const rawFetchFn = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    const hasMockFetch = Boolean(deps.fetchImpl && deps.fetchImpl !== NATIVE_FETCH);
    const { config: rawCfg } = deps.db.getModelConfigRow();
    const provider = rawCfg.providers.find((p) => p.id === providerId);
    if (!provider) throw notFound(`provider not found: ${providerId}`);

    const keyId = typeof body.keyId === 'string' && body.keyId.trim() ? body.keyId.trim() : undefined;
    const matchedKeyEntry = keyId
      ? (provider.apiKeys ?? []).find((k) => k.id === keyId)
      : undefined;
    const apiKey =
      matchedKeyEntry?.apiKey?.trim() ||
      resolveActiveProviderCredentials(provider).apiKey ||
      '';
    if (!apiKey) {
      sendJson(res, 200, { ok: false, error: '未配置 API Key，无法查询余额' });
      return true;
    }
    if (/^https?:\/\//i.test(apiKey)) {
      sendJson(res, 200, { ok: false, error: '当前 API Key 误填为网址，请点击编辑替换为有效密钥 (sk-or-v1-...)' });
      return true;
    }
    const cleanBase = provider.baseUrl.replace(/\/+$/, '');
    const { url: parsedBase, fetchFn } = await resolveSafeProviderProbeTarget(
      cleanBase,
      rawFetchFn,
      hasMockFetch,
      'baseUrl',
    );
    const hostname = parsedBase.hostname.toLowerCase();
    const isOpenRouter = hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai');
    const creditsUrl = isOpenRouter
      ? `${getOriginOrCleanBase(cleanBase)}/api/v1/credits`
      : `${cleanBase}/credits`;
    try {
      const r = await fetchFn(creditsUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...resolveCommonProviderDefaultHeaders(cleanBase),
          ...(isOpenRouter ? { 'HTTP-Referer': 'https://rokbot.dev', 'X-Title': 'RokBot' } : {}),
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!r.ok) {
        const { text: rawTxt } = await readBoundedResponseText(r, MAX_PROBE_ERROR_BYTES).catch(() => ({ text: '' }));
        let errMsg = '';
        if (rawTxt) {
          try {
            const parsedErr = JSON.parse(rawTxt) as { error?: { message?: unknown } | string; message?: unknown };
            if (typeof parsedErr?.error === 'string') errMsg = parsedErr.error;
            else if (parsedErr?.error && typeof parsedErr.error === 'object' && typeof parsedErr.error.message === 'string') {
              errMsg = parsedErr.error.message;
            } else if (typeof parsedErr?.message === 'string') {
              errMsg = parsedErr.message;
            }
          } catch {
            // fallback to plain snippet
          }
        }
        sendJson(res, 200, { ok: false, status: r.status, error: (errMsg || rawTxt.slice(0, 160) || `HTTP ${r.status}`).slice(0, 200) });
        return true;
      }
      const { text: creditsText } = await readBoundedResponseText(r, MAX_PROVIDER_JSON_BYTES, {
        throwOnExceed: true,
        label: 'Provider credits response',
      });
      const j = JSON.parse(creditsText) as {
        data?: { total_credits?: unknown; total_usage?: unknown };
        total_credits?: unknown;
        total_usage?: unknown;
      };
      const totalCredits = Number(j?.data?.total_credits ?? j?.total_credits ?? 0);
      const totalUsage = Number(j?.data?.total_usage ?? j?.total_usage ?? 0);
      const remainingCredits = Math.max(0, totalCredits - totalUsage);
      sendJson(res, 200, {
        ok: true,
        totalCredits: Number.isFinite(totalCredits) ? totalCredits : 0,
        totalUsage: Number.isFinite(totalUsage) ? totalUsage : 0,
        remainingCredits: Number.isFinite(remainingCredits) ? remainingCredits : 0,
      });
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const provApplyDefaultMatch = /^\/model\/providers\/([^/]+)\/apply-default$/.exec(sub);
  if (provApplyDefaultMatch && method === 'POST') {
    const providerId = decodeURIComponent(provApplyDefaultMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const target = String(body.target ?? '').trim() as 'chat' | 'decision' | 'image' | 'video' | 'stt' | 'tts' | 'realtime';
    const model = String(body.model ?? '').trim();
    const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : model;
    const voice = typeof body.voice === 'string' && body.voice.trim() ? body.voice.trim() : undefined;
    if (!['chat', 'decision', 'image', 'video', 'stt', 'tts', 'realtime'].includes(target)) {
      throw badRequest(`invalid target: ${target}`);
    }
    if (!model) throw badRequest('model is required');

    const { config: rawCfg } = deps.db.getModelConfigRow();
    const provider = rawCfg.providers.find((p) => p.id === providerId);
    if (!provider) throw notFound(`provider not found: ${providerId}`);

    if (target === 'chat') {
      let profileId = '';
      const synced = deps.router.getSyncedCatalogV2()[providerId]?.models ?? [];
      const meta = synced.find((m) => m.id === model);
      deps.db.mutateModelConfig((cfg) => {
        let prof = cfg.profiles.find((pr) => pr.providerId === providerId && pr.model === model);
        if (!prof) {
          const ctx = meta?.contextWindowTokens ?? 128_000;
          const inferredEfforts =
            meta?.efforts && meta.efforts.length > 0
              ? meta.efforts
              : resolveModelCapabilities(model).efforts;
          prof = {
            id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${provider.name} · ${meta?.displayName || displayName}`,
            providerId,
            model,
            efforts: (inferredEfforts.length > 0
              ? ['default', ...inferredEfforts.filter((e) => e !== 'default')]
              : ['default', 'low', 'medium', 'high']) as EffortLevel[],
            contextWindowTokens: ctx,
            summaryThresholdTokens: Math.round(ctx * 0.75),
          };
          cfg.profiles.push(prof);
        }
        profileId = prof.id;
        cfg.defaultRoute = {
          profileId: prof.id,
          effort: cfg.defaultRoute?.effort ?? 'default',
          fallbacks: cfg.defaultRoute?.fallbacks ?? [],
        };
        return { config: cfg };
      });
      const reloaded = deps.hotReloadConfig?.('models');
      const modelResp = deps.router.getPublicResponse(true);
      sendJson(res, 200, {
        ok: true,
        target: 'chat',
        providerId,
        model,
        profileId,
        config: modelResp.config,
        pid: reloaded?.pid ?? process.pid,
      });
      return true;
    }

    if (target === 'decision') {
      let profileId = '';
      const synced = deps.router.getSyncedCatalogV2()[providerId]?.models ?? [];
      const meta = synced.find((m) => m.id === model);
      deps.router.addCustomCatalogModel(providerId, {
        model,
        modality: 'decision',
        displayName: meta?.displayName || displayName,
        enableProfile: false,
      });
      deps.db.mutateModelConfig((cfg) => {
        let prof = cfg.profiles.find((pr) => pr.providerId === providerId && pr.model === model);
        if (!prof) {
          const ctx = meta?.contextWindowTokens ?? 128_000;
          prof = {
            id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${provider.name} · ${meta?.displayName || displayName}`,
            providerId,
            model,
            efforts: ['default', 'low', 'medium', 'high'],
            contextWindowTokens: ctx,
            summaryThresholdTokens: Math.round(ctx * 0.75),
          };
          cfg.profiles.push(prof);
        }
        profileId = prof.id;
        cfg.scenarioRoutes = {
          ...(cfg.scenarioRoutes ?? {}),
          decisionGate: {
            profileId: prof.id,
            effort: cfg.scenarioRoutes?.decisionGate?.effort ?? 'default',
          },
        };
        return { config: cfg };
      });
      const reloaded = deps.hotReloadConfig?.('models');
      const modelResp = deps.router.getPublicResponse(true);
      sendJson(res, 200, {
        ok: true,
        target: 'decision',
        providerId,
        model,
        profileId,
        config: modelResp.config,
        syncedCatalogs: deps.router.getSyncedCatalogV2(),
        pid: reloaded?.pid ?? process.pid,
      });
      return true;
    }

    const curRaw = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const cur = normalizeMediaConfig(curRaw);
    const next: Record<string, unknown> = { ...cur, updatedAtMs: Date.now() };
    const cleanBase = provider.baseUrl.replace(/\/+$/, '');
    const providerKind = detectMediaProviderKind(cleanBase, provider.oauthProviderId, provider.id);
    const provKey = provider.authType === 'oauth' ? '' : (resolveActiveProviderCredentials(provider).apiKey ?? '');
    const oauthAcctId =
      provider.authType === 'oauth'
        ? (provider.oauthAccountId?.trim() ||
          deps.modelOAuth
            ?.listAccounts()
            .find((a) => a.providerId === provider.id && (a.status === 'connected' || a.status === 'expiring') && a.isActive !== false)?.id ||
          '')
        : '';

    if (Array.isArray(provider.enabledMediaModels?.[target]) && !provider.enabledMediaModels![target]!.includes(model)) {
      deps.db.mutateModelConfig((cfg) => {
        const p = cfg.providers.find((x) => x.id === providerId);
        const list = p?.enabledMediaModels?.[target];
        if (p && Array.isArray(list) && !list.includes(model)) {
          p.enabledMediaModels = {
            ...(p.enabledMediaModels ?? {}),
            [target]: [...list, model],
          };
        }
        return { config: cfg };
      });
    }

    if (target === 'image') {
      const derived = deriveMediaEndpointForProvider('imageGen', providerKind, cleanBase);
      next.imageGen = resolveMediaSectionFromModelProvider(deps.db, 'imageGen', cur.imageGen as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'video') {
      const derived = deriveMediaEndpointForProvider('videoGen', providerKind, cleanBase);
      next.videoGen = resolveMediaSectionFromModelProvider(deps.db, 'videoGen', cur.videoGen as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'stt') {
      const derived = deriveMediaEndpointForProvider('stt', providerKind, cleanBase);
      const sttEndpoint =
        providerKind === 'openai-codex' || model === 'codex-transcribe'
          ? 'https://chatgpt.com/backend-api/transcribe'
          : derived.endpoint;
      next.stt = resolveMediaSectionFromModelProvider(deps.db, 'stt', cur.stt as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: sttEndpoint,
        model,
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'tts') {
      const derived = deriveMediaEndpointForProvider('tts', providerKind, cleanBase);
      const ttsDesc = getMediaProviderDescriptor(providerKind);
      next.tts = resolveMediaSectionFromModelProvider(deps.db, 'tts', cur.tts as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(voice ? { voice, ...(ttsDesc?.tts?.clearRedundantVoice ? { referenceId: voice } : {}) } : {}),
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    } else if (target === 'realtime') {
      const derived = deriveMediaEndpointForProvider('realtimeVoice', providerKind, cleanBase);
      next.realtimeVoice = resolveMediaSectionFromModelProvider(deps.db, 'realtimeVoice', cur.realtimeVoice as Record<string, unknown>, {
        enabled: true,
        provider: providerKind,
        providerId: provider.id,
        providerName: provider.name,
        oauthAccountId: oauthAcctId,
        baseUrl: derived.baseUrl,
        url: derived.url || derived.baseUrl,
        endpoint: derived.endpoint,
        model,
        ...(voice ? { voice } : {}),
        ...(provKey ? { apiKey: provKey } : { clearApiKey: !provKey }),
      });
    }

    deps.db.setJsonScope('media_config', next);
    syncMediaFilesFromAdminConfig(deps.db.dataDir, next);
    const reloaded = deps.hotReloadConfig?.('media');
    if (!reloaded) clearExternalServiceConfigCache();

    sendJson(res, 200, {
      ok: true,
      target,
      providerId,
      model,
      mediaConfig: redactMediaConfig(next),
      pid: reloaded?.pid ?? process.pid,
    });
    return true;
  }

  const provCustomModelMatch = /^\/model\/providers\/([^/]+)\/custom-model$/.exec(sub);
  if (provCustomModelMatch && method === 'POST') {
    const providerId = decodeURIComponent(provCustomModelMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const model = String(body.model ?? '').trim();
    const modality =
      body.modality === 'chat' ||
      body.modality === 'image' ||
      body.modality === 'stt' ||
      body.modality === 'tts' ||
      body.modality === 'realtime' ||
      body.modality === 'embedding' ||
      body.modality === 'video' ||
      body.modality === 'decision'
        ? (body.modality as ModelModality)
        : undefined;
    const resAdd = deps.router.addCustomCatalogModel(providerId, {
      model,
      modality,
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      contextWindowTokens: typeof body.contextWindowTokens === 'number' ? body.contextWindowTokens : undefined,
      enableProfile: Boolean(body.enableProfile),
    });
    if (resAdd.profileCreated) {
      deps.hotReloadConfig?.('models');
    }
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    sendJson(res, 200, {
      ok: true,
      entry: resAdd.entry,
      ...(resAdd.profileCreated ? { profileCreated: resAdd.profileCreated } : {}),
      syncedCatalog: syncedCatalogs[providerId] ?? null,
      config: deps.router.getPublicResponse(true).config,
    });
    return true;
  }

  if (sub === '/model/reload' && method === 'POST') {
    await readJson(req, 16 * 1024).catch(() => ({}));
    const reloaded = deps.hotReloadConfig?.('models');
    const modelResp = deps.router.getPublicResponse(true);
    sendJson(res, 200, {
      ...modelResp,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/reload' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const rawScope = typeof body.scope === 'string' ? body.scope.trim() : 'all';
    const scope: HotReloadScope =
      rawScope === 'models' || rawScope === 'api' || rawScope === 'media' || rawScope === 'all'
        ? rawScope
        : (() => {
            throw badRequest(`invalid reload scope: ${rawScope}`);
          })();
    const changedAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (deps.hotReloadConfig) {
      sendJson(res, 200, deps.hotReloadConfig(scope, changedAgentId));
    } else {
      const modelRes = scope === 'models' || scope === 'all' ? deps.router.reloadFromDb(changedAgentId ? { agentId: changedAgentId } : undefined) : undefined;
      if (scope === 'media' || scope === 'all') clearExternalServiceConfigCache();
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        scope,
        ...(modelRes ? { reload: modelRes.reload } : {}),
      });
    }
    return true;
  }

  return false;
}
