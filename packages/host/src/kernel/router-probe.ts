import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import type { ModelTestResult } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  type DnsLookupFn,
} from '../util/ssrf.js';
import { classifyModelModality, isOpenRouterBaseUrl } from './model-catalog.js';
import { mergeProviderHeaders, resolveCommonProviderDefaultHeaders } from './provider-catalog.js';
import { createCursorChatFetch } from './providers/cursor-adapter.js';
import { DemoLlmProvider } from './providers/demo.js';
import {
  createChatClassifierDecisionProvider,
  createDedicatedDecisionProvider,
  createProvider,
  detectDecisionProviderKind,
  type DecisionProvider,
} from './providers/index.js';
import { ProviderError, type FetchLike } from './providers/types.js';
import {
  buildOAuthHeaders,
  normalizeApiKeyInput,
  normalizeOpenRouterBaseUrl,
  resolveActiveProviderCredentials,
  type ProviderRuntime,
} from './router-credentials.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;

function isLiteralLoopbackUrl(parsed: URL): boolean {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.endsWith('.localhost');
}

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    const res = await fetchFn(target, { ...init, redirect: 'error' });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

async function validateAndPinProbeUrl(
  rawUrl: string,
  hasCustomFetch: boolean,
  lookupFn?: DnsLookupFn,
): Promise<{ parsed: URL; addresses: LookupAddress[] }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, `Invalid URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'baseUrl must not contain credentials');
  }
  const allowLocalhost = isLiteralLoopbackUrl(parsed);
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
  try {
    if (!hasCustomFetch || lookupFn || isMockedDns) {
      const checked = await assertSafeFetchAddresses(rawUrl, allowLocalhost, lookupFn);
      return { parsed: checked.url, addresses: checked.addresses };
    }
    return { parsed: assertSafeEndpointUrlSync(rawUrl, allowLocalhost), addresses: [] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/SSRF blocked/i.test(msg)) {
      throw new HttpError(403, msg);
    }
    throw new HttpError(400, msg);
  }
}

export async function probeModelProfile(
  db: HostDatabase,
  runtime: ProviderRuntime,
  input?:
    | string
    | {
        profileId?: string;
        providerId?: string;
        apiFormat?: 'openai' | 'openai-responses' | 'anthropic' | 'demo';
        baseUrl?: string;
        apiKey?: string;
        model?: string;
      },
  lookupFn?: DnsLookupFn,
): Promise<
  ModelTestResult & {
    replyPreview: string;
    statusCode?: number;
    message: string;
  }
> {
  const start = Date.now();
  const { config } = db.getModelConfigRow();
  const opts = typeof input === 'string' ? { profileId: input } : input ?? {};

  let pid = opts.profileId ?? config.defaultRoute?.profileId ?? config.profiles[0]?.id ?? 'prof-demo';
  const savedProfile = config.profiles.find((p) => p.id === pid);
  const savedProvider =
    (opts.providerId ? config.providers.find((p) => p.id === opts.providerId) : undefined) ??
    (savedProfile ? config.providers.find((p) => p.id === savedProfile.providerId) : undefined);

  if (!opts.baseUrl && !opts.apiFormat && !savedProfile) {
    throw new HttpError(404, `unknown profile: ${pid}`);
  }
  if (!opts.baseUrl && opts.apiFormat !== 'demo' && !savedProvider) {
    throw new HttpError(404, `unknown provider: ${savedProfile?.providerId ?? opts.providerId ?? 'unknown'}`);
  }

  const savedProvActiveCred =
    savedProvider && savedProvider.baseUrl !== 'demo://local' && savedProvider.authType !== 'oauth'
      ? resolveActiveProviderCredentials(savedProvider)
      : null;
  const rawBaseUrl = opts.baseUrl?.trim() || savedProvActiveCred?.baseUrl || savedProvider?.baseUrl || 'demo://local';
  const baseUrl = normalizeOpenRouterBaseUrl(rawBaseUrl);
  const apiFormat =
    opts.apiFormat ||
    (baseUrl === 'demo://local' ? 'demo' : savedProvActiveCred?.apiFormat ?? savedProvider?.apiFormat ?? 'openai');

  // Refuse/strip saved secrets when caller overrides baseUrl to a different origin than the stored provider.
  let baseUrlOriginMismatch = false;
  if (opts.baseUrl?.trim() && savedProvider && savedProvider.baseUrl !== 'demo://local') {
    const savedBase = normalizeOpenRouterBaseUrl(savedProvActiveCred?.baseUrl || savedProvider.baseUrl);
    const savedPrimaryBase = normalizeOpenRouterBaseUrl(savedProvider.baseUrl);
    try {
      const overrideOrigin = new URL(baseUrl).origin;
      const savedOrigin = new URL(savedBase).origin;
      const savedPrimaryOrigin = new URL(savedPrimaryBase).origin;
      if (overrideOrigin !== savedOrigin && overrideOrigin !== savedPrimaryOrigin) {
        baseUrlOriginMismatch = true;
      }
    } catch {
      baseUrlOriginMismatch = true;
    }
  }

  const explicitApiKey = normalizeApiKeyInput(opts.apiKey);
  const hasSavedSecrets = Boolean(
    savedProvider &&
      (savedProvActiveCred?.apiKey ||
        normalizeApiKeyInput(savedProvider.apiKey) ||
        (savedProvider.authType === 'oauth' && savedProvider.oauthAccountId) ||
        (savedProvActiveCred?.headers && Object.keys(savedProvActiveCred.headers).length > 0) ||
        (savedProvider.headers && Object.keys(savedProvider.headers).length > 0)),
  );
  if (baseUrlOriginMismatch && !explicitApiKey && hasSavedSecrets) {
    throw new HttpError(400, 'Overridden baseUrl origin differs from stored provider; refusing to reuse saved credentials');
  }

  const isOAuth =
    !baseUrlOriginMismatch &&
    !explicitApiKey &&
    savedProvider?.authType === 'oauth' &&
    Boolean(savedProvider.oauthAccountId) &&
    Boolean(runtime.oauthManager);
  let apiKey =
    explicitApiKey ??
    (baseUrlOriginMismatch
      ? undefined
      : isOAuth
        ? undefined
        : savedProvActiveCred?.apiKey ?? normalizeApiKeyInput(savedProvider?.apiKey));
  if (isOAuth && savedProvider?.oauthAccountId && runtime.oauthManager) {
    try {
      apiKey = await runtime.oauthManager.resolveAccessToken(savedProvider.oauthAccountId);
    } catch (err) {
      const latencyMs = Date.now() - start;
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        profileId: pid,
        providerId: savedProvider.id,
        model: opts.model?.trim() || savedProfile?.model || 'rokbot-demo-1',
        reply: '',
        replyPreview: '',
        latencyMs,
        error: msg,
        message: msg,
        testedAtMs: Date.now(),
      };
    }
  }
  const model = opts.model?.trim() || savedProfile?.model || 'rokbot-demo-1';
  const providerId = savedProvider?.id || opts.providerId || 'inline-test';
  if (!opts.profileId && opts.baseUrl) pid = 'inline-profile';

  const useDemo = baseUrl === 'demo://local' || apiFormat === 'demo';
  if (!useDemo && !isOAuth) {
    if (apiKey && /^https?:\/\//i.test(apiKey)) {
      const msg = '当前 API Key 误填为网址而非密钥，请在「账号」中点击编辑并填入有效的 API Key (如 sk-or-v1-...)';
      return {
        ok: false,
        profileId: pid,
        providerId,
        model,
        reply: '',
        replyPreview: '',
        latencyMs: Date.now() - start,
        statusCode: 400,
        error: msg,
        message: msg,
        testedAtMs: Date.now(),
      };
    }
    if (!apiKey && isOpenRouterBaseUrl(baseUrl)) {
      const msg = '未配置 OpenRouter API Key，请先在「账号」中填写有效密钥 (sk-or-v1-...)';
      return {
        ok: false,
        profileId: pid,
        providerId,
        model,
        reply: '',
        replyPreview: '',
        latencyMs: Date.now() - start,
        statusCode: 401,
        error: msg,
        message: msg,
        testedAtMs: Date.now(),
      };
    }
  }
  const extraDefaultHeaders = resolveCommonProviderDefaultHeaders(baseUrl);
  if (isOpenRouterBaseUrl(baseUrl)) {
    extraDefaultHeaders['HTTP-Referer'] ??= 'https://rokbot.dev';
    extraDefaultHeaders['X-Title'] ??= 'RokBot';
  }
  const baseCredHeaders = mergeProviderHeaders(
    extraDefaultHeaders,
    baseUrlOriginMismatch ? undefined : (savedProvActiveCred?.headers ?? savedProvider?.headers),
  );
  const isMagpieTest =
    !baseUrlOriginMismatch &&
    isOAuth &&
    Boolean(savedProvider?.oauthProviderId?.startsWith('magpie:')) &&
    Boolean(savedProvider?.oauthAccountId) &&
    Boolean(runtime.magpiePlugins);
  const isCursorTest =
    !baseUrlOriginMismatch &&
    !isMagpieTest &&
    isOAuth &&
    (savedProvider?.oauthProviderId === 'cursor' || baseUrl.toLowerCase().includes('api2.cursor.sh'));
  const oauthHeaders = isOAuth ? buildOAuthHeaders(savedProvider?.oauthProviderId, apiKey) : undefined;
  const magpieRuntime =
    isMagpieTest && savedProvider?.oauthProviderId && savedProvider?.oauthAccountId && runtime.magpiePlugins
      ? await runtime.magpiePlugins.createRuntimeFetch(
          savedProvider.oauthProviderId.slice('magpie:'.length),
          savedProvider.oauthAccountId,
        )
      : null;

  const modelDecisionKind = !useDemo
    ? detectDecisionProviderKind(
        {
          apiFormat,
          baseUrl: magpieRuntime?.baseUrl || baseUrl,
          oauthProviderId: baseUrlOriginMismatch ? undefined : savedProvider?.oauthProviderId,
        },
        model,
      )
    : 'chat-classifier';
  const isDecisionTest =
    !useDemo && (classifyModelModality(model) === 'decision' || modelDecisionKind !== 'chat-classifier');
  const decisionKind = isDecisionTest
    ? detectDecisionProviderKind(
        {
          apiFormat,
          baseUrl: magpieRuntime?.baseUrl || baseUrl,
          oauthProviderId: baseUrlOriginMismatch ? undefined : savedProvider?.oauthProviderId,
          extraEndpoints: baseUrlOriginMismatch ? undefined : savedProvider?.extraEndpoints,
        },
        model,
      )
    : 'chat-classifier';

  const epOverride =
    !baseUrlOriginMismatch ? savedProvider?.extraEndpoints?.decision?.trim() || undefined : undefined;

  const injectedFetch = runtime.fetchImpl;
  const hasCustomFetch = Boolean(
    (injectedFetch && injectedFetch !== NATIVE_FETCH) ||
      (magpieRuntime?.fetchImpl && magpieRuntime.fetchImpl !== NATIVE_FETCH),
  );
  let safeRuntimeFetch: FetchLike | undefined = injectedFetch ? wrapNoRedirectFetch(injectedFetch) : undefined;
  if (!useDemo) {
    const primaryTargetUrl = magpieRuntime?.baseUrl || baseUrl;
    const primaryValidated = await validateAndPinProbeUrl(primaryTargetUrl, hasCustomFetch, lookupFn);
    let targetAddresses = primaryValidated.addresses;
    if (isDecisionTest && decisionKind !== 'chat-classifier' && epOverride) {
      const epValidated = await validateAndPinProbeUrl(epOverride, hasCustomFetch, lookupFn);
      targetAddresses = epValidated.addresses;
    }
    if (!hasCustomFetch) {
      safeRuntimeFetch = createPinnedFetch(targetAddresses) as FetchLike;
    }
  }

  const cursorFetchFor = async (tok?: string) =>
    magpieRuntime?.fetchImpl
      ? wrapNoRedirectFetch(magpieRuntime.fetchImpl)
      : isCursorTest && tok
        ? createCursorChatFetch(tok, { customFetchImpl: safeRuntimeFetch })
        : safeRuntimeFetch;
  const buildTestProvider = (tok?: string, customFetch?: FetchLike) => {
    const mergedHdrs =
      baseCredHeaders || oauthHeaders || magpieRuntime?.headers
        ? { ...(baseCredHeaders ?? {}), ...(oauthHeaders ?? {}), ...(magpieRuntime?.headers ?? {}) }
        : undefined;
    return useDemo
      ? new DemoLlmProvider(providerId, 0)
      : createProvider(
          {
            id: providerId,
            name: savedProvider?.name ?? 'Inline Test',
            apiFormat: apiFormat as 'openai' | 'openai-responses' | 'anthropic',
            baseUrl: magpieRuntime?.baseUrl || baseUrl,
            ...(magpieRuntime?.apiKey || tok ? { apiKey: magpieRuntime?.apiKey || tok } : {}),
            ...(isOAuth ? { authMode: 'oauth' as const } : {}),
            ...(!baseUrlOriginMismatch && savedProvider?.oauthProviderId
              ? { oauthProviderId: savedProvider.oauthProviderId }
              : {}),
            ...(mergedHdrs ? { headers: mergedHdrs } : {}),
          },
          customFetch ?? safeRuntimeFetch,
        );
  };

  try {
    if (isDecisionTest) {
      const mergedHeaders =
        oauthHeaders || magpieRuntime?.headers || baseCredHeaders
          ? { ...(baseCredHeaders ?? {}), ...(oauthHeaders ?? {}), ...(magpieRuntime?.headers ?? {}) }
          : undefined;
      const buildDecisionTestProvider = (tok?: string, customFetch?: FetchLike): DecisionProvider => {
        const effBase = magpieRuntime?.baseUrl || baseUrl;
        const effKey = magpieRuntime?.apiKey || tok;
        if (decisionKind !== 'chat-classifier') {
          return createDedicatedDecisionProvider(
            decisionKind,
            {
              id: providerId,
              model,
              baseUrl: effBase,
              ...(effKey ? { apiKey: effKey } : {}),
              ...(isOAuth ? { authMode: 'oauth' as const } : {}),
              ...(mergedHeaders ? { headers: mergedHeaders } : {}),
              ...(epOverride ? { endpointUrl: epOverride } : {}),
            },
            customFetch ?? safeRuntimeFetch,
          );
        }
        return createChatClassifierDecisionProvider({
          id: providerId,
          model,
          provider: buildTestProvider(tok, customFetch),
        });
      };

      let retriedDecisionOAuth = false;
      let decProvider = buildDecisionTestProvider(apiKey, await cursorFetchFor(apiKey));
      let decRes;
      while (true) {
        try {
          decRes = await decProvider.decide({
            instruction: 'Connectivity check. Reply OK.',
            input: 'Health check ping',
            candidates: ['OK', 'FAIL'],
            timeoutMs: 12_000,
          });
          break;
        } catch (innerErr) {
          const st = innerErr instanceof ProviderError ? innerErr.status : null;
          if (
            !retriedDecisionOAuth &&
            st === 401 &&
            isOAuth &&
            savedProvider?.oauthAccountId &&
            runtime.oauthManager
          ) {
            retriedDecisionOAuth = true;
            const refreshed = await runtime.oauthManager.resolveAccessToken(savedProvider.oauthAccountId, {
              forceRefresh: true,
            });
            decProvider = buildDecisionTestProvider(refreshed, await cursorFetchFor(refreshed));
            continue;
          }
          throw innerErr;
        }
      }
      const reply =
        decisionKind === 'openai-moderation'
          ? decRes.flagged
            ? 'Moderation OK (flagged)'
            : 'Moderation OK (unflagged)'
          : decisionKind === 'rerank'
            ? decRes.label
              ? `Rerank OK: ${decRes.label}`
              : 'Rerank OK'
            : decRes.label || decRes.rawLabel || 'Decision OK';
      const latencyMs = Date.now() - start;
      return {
        ok: true,
        profileId: pid,
        providerId,
        model,
        reply,
        replyPreview: reply.slice(0, 200),
        latencyMs,
        statusCode: 200,
        error: null,
        message: 'Decision endpoint verified',
        testedAtMs: Date.now(),
      };
    }

    let reply = '';
    let ttftMs: number | undefined;
    let provider = buildTestProvider(apiKey, await cursorFetchFor(apiKey));
    let retriedOAuth = false;
    while (true) {
      try {
        reply = '';
        ttftMs = undefined;
        for await (const ev of provider.stream({
          model,
          messages: [{ role: 'user', content: 'Reply with a short hello and confirm connectivity.' }],
          maxOutputTokens: 32,
        })) {
          if (ev.type === 'text') {
            if (ttftMs === undefined) ttftMs = Date.now() - start;
            reply += ev.delta;
          }
        }
        break;
      } catch (innerErr) {
        const st = innerErr instanceof ProviderError ? innerErr.status : null;
        if (
          !retriedOAuth &&
          !reply &&
          st === 401 &&
          isOAuth &&
          savedProvider?.oauthAccountId &&
          runtime.oauthManager
        ) {
          retriedOAuth = true;
          const refreshed = await runtime.oauthManager.resolveAccessToken(savedProvider.oauthAccountId, {
            forceRefresh: true,
          });
          provider = buildTestProvider(refreshed, await cursorFetchFor(refreshed));
          continue;
        }
        throw innerErr;
      }
    }
    const latencyMs = Date.now() - start;
    return {
      ok: true,
      profileId: pid,
      providerId,
      model,
      reply,
      replyPreview: reply.slice(0, 200),
      latencyMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      statusCode: 200,
      error: null,
      message: 'Connection verified',
      testedAtMs: Date.now(),
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const statusCode = err instanceof ProviderError && err.status !== null ? err.status : undefined;
    const error = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      profileId: pid,
      providerId,
      model,
      reply: '',
      replyPreview: '',
      latencyMs,
      ...(statusCode !== undefined ? { statusCode } : {}),
      error,
      message: error,
      testedAtMs: Date.now(),
    };
  }
}
