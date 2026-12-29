import type { SyncedModelEntry } from '@rokbot/protocol';
import { classifyModelModality, inferModelContextWindow } from '../model-catalog.js';
import { EFFORTS, resolveModelCapabilities } from '../providers/model-policy.js';
import type { FetchLike } from '../providers/types.js';
import { parseTimestampMs } from './normalize.js';
import type { MagpieAuthScope, MagpieUsageResult, MagpieUsageWindowResult, RawPluginHookBundle } from './types.js';

interface RuntimeContext {
  authScope: MagpieAuthScope;
  ensureProviderLoaded(providerId: string): Promise<RawPluginHookBundle>;
  readStoredAuth(accountId: string): Record<string, unknown> | null;
}

export async function createRuntimeFetch(
  runtime: RuntimeContext,
  magpieProviderId: string,
  accountId: string,
  ctx?: { sessionId?: string; modelId?: string; agentId?: string },
): Promise<{
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  fetchImpl?: FetchLike;
}> {
  const bundle = await runtime.ensureProviderLoaded(magpieProviderId);
  const loaderFn = bundle.auth.loader;
  const getAuth = async () => runtime.readStoredAuth(accountId);
  const stored = await getAuth();
  const fallbackKey = String(stored?.access || stored?.key || 'magpie-plugin-session');

  let baseUrl = bundle.summary.baseUrl;
  let apiKey = fallbackKey;
  const headers: Record<string, string> = {};
  let fetchImpl: FetchLike | undefined;

  if (typeof loaderFn === 'function') {
    const opts = await runtime.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
      (await loaderFn(getAuth, JSON.parse(JSON.stringify(bundle.providerConfig)))) as Record<string, unknown> | null,
    );
    baseUrl =
      typeof opts?.baseURL === 'string' && opts.baseURL.trim()
        ? opts.baseURL.trim()
        : bundle.summary.baseUrl;
    apiKey = typeof opts?.apiKey === 'string' ? opts.apiKey : fallbackKey;
    if (opts?.headers && typeof opts.headers === 'object') {
      for (const [k, v] of Object.entries(opts.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    fetchImpl = typeof opts?.fetch === 'function' ? (opts.fetch as FetchLike) : undefined;
  }

  const chatHeadersHook = bundle.hooks['chat.headers'];
  if (typeof chatHeadersHook === 'function') {
    try {
      const hookOut: { headers: Record<string, string> } = { headers: { ...headers } };
      await runtime.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
        (chatHeadersHook as (i: unknown, o: { headers: Record<string, string> }) => Promise<void> | void)(
          {
            sessionID: ctx?.sessionId ?? '',
            agent: ctx?.agentId ?? '',
            model: { id: ctx?.modelId ?? '', providerID: magpieProviderId },
            provider: { info: { id: magpieProviderId } },
          },
          hookOut,
        ),
      );
      if (hookOut.headers && typeof hookOut.headers === 'object') {
        for (const [k, v] of Object.entries(hookOut.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }
      }
    } catch {
      // Never allow a misbehaving third-party plugin chat.headers hook to break inference.
    }
  }

  return {
    baseUrl,
    apiKey,
    headers,
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

export async function fetchModels(runtime: RuntimeContext, magpieProviderId: string, accountId: string): Promise<SyncedModelEntry[]> {
  const bundle = await runtime.ensureProviderLoaded(magpieProviderId);
  const provHook = bundle.hooks.provider as Record<string, unknown> | undefined;
  const modelsFn = provHook && typeof provHook.models === 'function' ? provHook.models : null;

  let rawMap: Record<string, Record<string, unknown>> = {};
  if (modelsFn) {
    const authObj = runtime.readStoredAuth(accountId);
    try {
      const res = await runtime.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
        (await modelsFn(JSON.parse(JSON.stringify(bundle.providerConfig)), {
          auth: authObj,
          refresh: true,
        })) as Record<string, Record<string, unknown>> | null,
      );
      if (res && typeof res === 'object') rawMap = res;
    } catch {
      // Fallback to static config models below
    }
  }

  if (Object.keys(rawMap).length === 0) {
    const staticMap = bundle.providerConfig.models;
    if (staticMap && typeof staticMap === 'object' && !Array.isArray(staticMap)) {
      rawMap = staticMap as Record<string, Record<string, unknown>>;
    }
  }

  const entries: SyncedModelEntry[] = [];
  for (const [id, m] of Object.entries(rawMap)) {
    if (!id || (m && m.status === 'deprecated')) continue;
    const limit = (m?.limit ?? {}) as Record<string, unknown>;
    const ctxNum = Number(limit.context);
    const outNum = Number(limit.output);
    const name = typeof m?.name === 'string' && m.name.trim() ? m.name.trim() : id;
    const rawVariants =
      m?.variants && typeof m.variants === 'object' && !Array.isArray(m.variants)
        ? Object.keys(m.variants as Record<string, unknown>)
        : [];
    const normalizedVariants = new Set(
      rawVariants.map((v) => {
        const low = v.trim().toLowerCase();
        return low === 'off' ? 'none' : low;
      }),
    );
    const matchedEfforts = EFFORTS.filter((e) => normalizedVariants.has(e));
    const efforts =
      matchedEfforts.length > 0 ? [...matchedEfforts] : resolveModelCapabilities(id).efforts;
    const modality = classifyModelModality(id);
    const rawCtx = Number.isFinite(ctxNum) && ctxNum > 0 ? Math.round(ctxNum) : undefined;
    const contextWindowTokens = modality === 'chat' ? inferModelContextWindow(id, rawCtx) : rawCtx;
    entries.push({
      id,
      displayName: name,
      modality,
      ...(contextWindowTokens ? { contextWindowTokens } : {}),
      ...(Number.isFinite(outNum) && outNum > 0 ? { maxOutputTokens: Math.round(outNum) } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      source: modelsFn ? 'live' : 'builtin',
    });
  }
  return entries;
}

export async function fetchUsage(runtime: RuntimeContext, magpieProviderId: string, accountId: string): Promise<MagpieUsageResult> {
  const bundle = await runtime.ensureProviderLoaded(magpieProviderId);
  const usageFn = bundle.auth.usage;
  if (typeof usageFn !== 'function') {
    return { windows: [], error: null };
  }
  const getAuth = async () => runtime.readStoredAuth(accountId);
  const res = await runtime.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
    (await usageFn(getAuth, JSON.parse(JSON.stringify(bundle.providerConfig)))) as Record<string, unknown> | null,
  );
  if (!res || typeof res !== 'object') {
    return { windows: [], error: null };
  }

  const rawWins = Array.isArray(res.windows) ? res.windows : [];
  const windows: MagpieUsageWindowResult[] = [];
  for (const wRaw of rawWins) {
    const w = (wRaw ?? {}) as Record<string, unknown>;
    const name = typeof w.name === 'string' && w.name.trim() ? w.name.trim() : 'Usage';
    const used = typeof w.used === 'number' && Number.isFinite(w.used) ? w.used : 0;
    const resetsAtMs = parseTimestampMs(w.resetsAt);
    const startsAtMs = parseTimestampMs(w.startsAt);
    const spanSec = typeof w.span === 'number' && w.span > 0 ? w.span : null;
    let display = typeof w.display === 'string' ? w.display : typeof w.balanceText === 'string' ? w.balanceText : undefined;
    if (!display && typeof w.amount === 'number' && typeof w.limit === 'number') {
      const unit = typeof w.unit === 'string' ? ` ${w.unit}` : '';
      display = `${w.amount} / ${w.limit}${unit}`;
    }
    windows.push({
      name,
      usedPercent: used,
      resetsAtMs,
      startsAtMs,
      spanSec,
      ...(display ? { display } : {}),
    });
  }

  const balance =
    typeof res.balance === 'number' && Number.isFinite(res.balance) ? res.balance : null;
  return {
    planType: typeof res.plan === 'string' && res.plan.trim() ? res.plan.trim() : null,
    accountLabel: typeof res.user === 'string' && res.user.trim() ? res.user.trim() : null,
    creditsBalance: balance,
    windows,
    error: typeof res.error === 'string' && res.error.trim() ? res.error.trim() : null,
  };
}
