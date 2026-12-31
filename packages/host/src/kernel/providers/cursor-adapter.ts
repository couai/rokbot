/**
 * Cursor OAuth adapter & ConnectRPC/bridge wrapper for @rokbot/host-native.
 * Powered by vendored MIT-licensed @magpie-community/opencode-cursor-auth@0.2.89.
 */

import type { SyncedModelEntry } from '@rokbot/protocol';
import { badRequest } from '../../util/http.js';
import { readBoundedResponseText } from '../../util/ssrf.js';
import { extractModelFamily, inferModelContextWindow, inferModelDisplayName } from '../model-catalog.js';
import { CursorAuthPlugin, type CursorAuthPluginInstance } from './cursor-bridge/index.mjs';
import { redactApiKey } from './model-errors.js';
import { EFFORTS, resolveModelCapabilities } from './model-policy.js';
import type { FetchLike } from './types.js';

export const CURSOR_API_BASE = 'https://api2.cursor.sh';
export const CURSOR_WEBSITE = 'https://cursor.com';
const CONNECT_UA = 'connect-es/1.6.1';
const MAX_CURSOR_ERROR_BYTES = 64 * 1024;
const MAX_CURSOR_RESPONSE_BYTES = 4 * 1024 * 1024;

let pluginSingletonPromise: Promise<CursorAuthPluginInstance> | null = null;

function getCursorPlugin(): Promise<CursorAuthPluginInstance> {
  if (!pluginSingletonPromise) {
    pluginSingletonPromise = CursorAuthPlugin({}).catch((err: unknown) => {
      pluginSingletonPromise = null;
      throw err;
    });
  }
  return pluginSingletonPromise!;
}

export function cursorConnectHeaders(accessToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'user-agent': CONNECT_UA,
    Authorization: `Bearer ${accessToken}`,
    'x-cursor-client-type': 'cli',
    'x-ghost-mode': 'true',
  };
}

export function decodeJwtExpiryMs(token: string): number | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return payload.exp > 1e12 ? payload.exp : payload.exp * 1000;
    }
  } catch {
    // ignore malformed JWT
  }
  return null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? num : num * 1000;
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

async function cursorUnaryPost(
  path: string,
  accessToken: string,
  body: Record<string, unknown>,
  fetchImpl?: FetchLike,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  const f = fetchImpl ?? (globalThis.fetch as FetchLike);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await f(`${CURSOR_API_BASE}/${path}`, {
      method: 'POST',
      headers: cursorConnectHeaders(accessToken),
      body: JSON.stringify(body),
      signal: ctrl.signal,
      redirect: 'error',
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Cursor ${path} unexpected redirect (HTTP ${res.status})`);
    }
    if (!res.ok) {
      const { text: errText } = await readBoundedResponseText(res, MAX_CURSOR_ERROR_BYTES).catch(() => ({
        text: '',
        truncated: false,
      }));
      const safeErr = redactApiKey(errText, accessToken).slice(0, 180);
      throw new Error(redactApiKey(`Cursor ${path} HTTP ${res.status}: ${safeErr}`, accessToken));
    }
    const { text } = await readBoundedResponseText(res, MAX_CURSOR_RESPONSE_BYTES, {
      throwOnExceed: true,
      label: `Cursor ${path} response`,
    });
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof Error && accessToken.length >= 8 && err.message.includes(accessToken)) {
      throw new Error(redactApiKey(err.message, accessToken), { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export interface CursorAccountIdentity {
  email?: string;
  plan?: string;
  merged?: boolean;
  period?: 'weekly' | 'monthly' | '';
}

export async function fetchCursorAccountIdentity(
  accessToken: string,
  fetchImpl?: FetchLike,
): Promise<CursorAccountIdentity> {
  const [meRes, planRes] = await Promise.allSettled([
    cursorUnaryPost('aiserver.v1.DashboardService/GetMe', accessToken, {}, fetchImpl, 10_000),
    cursorUnaryPost('aiserver.v1.DashboardService/GetPlanInfo', accessToken, {}, fetchImpl, 10_000),
  ]);
  const out: CursorAccountIdentity = {};
  if (meRes.status === 'fulfilled') {
    const email = typeof meRes.value.email === 'string' ? meRes.value.email.trim() : '';
    if (email) out.email = email;
  }
  if (planRes.status === 'fulfilled') {
    const planInfo = planRes.value.planInfo as Record<string, unknown> | undefined;
    const plan = typeof planInfo?.planName === 'string' ? planInfo.planName.trim() : '';
    if (plan) out.plan = plan;
    if (planRes.value.isMerged === true) out.merged = true;
    const rawPeriod = planInfo?.includedUsagePeriod;
    if (rawPeriod === 'INCLUDED_USAGE_PERIOD_WEEKLY' || rawPeriod === 2) {
      out.period = 'weekly';
    } else if (rawPeriod === 'INCLUDED_USAGE_PERIOD_MONTHLY' || rawPeriod === 1) {
      out.period = 'monthly';
    }
  }
  return out;
}

export async function exchangeCursorApiKey(
  apiKey: string,
  fetchImpl?: FetchLike,
): Promise<{ accessToken: string; expiresAtMs: number | null }> {
  const key = apiKey.trim();
  if (!key) throw badRequest('Cursor API key is required');
  const f = fetchImpl ?? (globalThis.fetch as FetchLike);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  timer.unref?.();
  try {
    const res = await f(`${CURSOR_API_BASE}/auth/exchange_user_api_key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: '{}',
      signal: ctrl.signal,
      redirect: 'error',
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw badRequest(`Cursor API key exchange unexpected redirect (${res.status})`);
    }
    if (!res.ok) {
      const { text: errText } = await readBoundedResponseText(res, MAX_CURSOR_ERROR_BYTES).catch(() => ({
        text: '',
        truncated: false,
      }));
      const safeErr = redactApiKey(errText, key);
      throw badRequest(
        redactApiKey(`Cursor API key exchange failed (${res.status}): ${(safeErr || 'missing accessToken').slice(0, 180)}`, key),
      );
    }
    const { text } = await readBoundedResponseText(res, MAX_CURSOR_RESPONSE_BYTES, {
      throwOnExceed: true,
      label: 'Cursor API key exchange response',
    });
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = {};
    }
    const accessToken = typeof json.accessToken === 'string' ? json.accessToken.trim() : '';
    if (!accessToken) {
      const safeText = redactApiKey(text, key);
      throw badRequest(
        redactApiKey(`Cursor API key exchange failed (${res.status}): ${(safeText || 'missing accessToken').slice(0, 180)}`, key),
      );
    }
    return { accessToken, expiresAtMs: decodeJwtExpiryMs(accessToken) };
  } catch (err) {
    if (err instanceof Error && key.length >= 8 && err.message.includes(key)) {
      throw badRequest(redactApiKey(err.message, key));
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function parseDirectCursorModels(payloads: Array<Record<string, unknown>>): SyncedModelEntry[] {
  const byId = new Map<string, SyncedModelEntry>();
  byId.set('auto', {
    id: 'auto',
    displayName: 'Auto',
    modality: 'chat',
    contextWindowTokens: 200_000,
    family: 'auto',
    source: 'live',
  });

  for (const payload of payloads) {
    const lists = [payload.models, payload.usableModels, payload.availableModels];
    for (const rawList of lists) {
      if (!Array.isArray(rawList)) continue;
      for (const item of rawList) {
        if (typeof item === 'string') {
          const id = item.trim();
          if (!id || byId.has(id)) continue;
          const capEfforts = resolveModelCapabilities(id).efforts;
          byId.set(id, {
            id,
            displayName: inferModelDisplayName(id),
            modality: 'chat',
            contextWindowTokens: inferModelContextWindow(id),
            ...(capEfforts.length > 0 ? { efforts: capEfforts } : {}),
            family: extractModelFamily(id),
            source: 'live',
          });
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const id = String(obj.modelId ?? obj.id ?? obj.name ?? '').trim();
        if (!id) continue;
        const displayRaw =
          typeof obj.clientDisplayName === 'string' && obj.clientDisplayName.trim()
            ? obj.clientDisplayName.trim()
            : typeof obj.displayName === 'string' && obj.displayName.trim()
              ? obj.displayName.trim()
              : undefined;
        const ctxRaw = Number(obj.maxContextWindow ?? obj.contextWindow ?? obj.contextWindowTokens ?? 0);
        const contextWindowTokens =
          Number.isFinite(ctxRaw) && ctxRaw > 0 ? ctxRaw : inferModelContextWindow(id);
        const capEfforts = resolveModelCapabilities(id).efforts;
        byId.set(id, {
          id,
          displayName: inferModelDisplayName(id, displayRaw),
          modality: 'chat',
          contextWindowTokens,
          ...(capEfforts.length > 0 ? { efforts: capEfforts } : {}),
          family: extractModelFamily(id),
          source: 'live',
        });
      }
    }
  }
  return [...byId.values()];
}

async function fetchCursorModelsDirect(accessToken: string, fetchImpl?: FetchLike): Promise<SyncedModelEntry[]> {
  const [availRes, usableRes] = await Promise.allSettled([
    cursorUnaryPost(
      'aiserver.v1.AiService/AvailableModels',
      accessToken,
      { useModelParameters: true, doNotUseMarkdown: true },
      fetchImpl,
      15_000,
    ),
    cursorUnaryPost('agent.v1.AgentService/GetUsableModels', accessToken, {}, fetchImpl, 15_000),
  ]);
  const payloads: Array<Record<string, unknown>> = [];
  if (availRes.status === 'fulfilled') payloads.push(availRes.value);
  if (usableRes.status === 'fulfilled') payloads.push(usableRes.value);
  if (payloads.length === 0) {
    const err = availRes.status === 'rejected' ? availRes.reason : usableRes.status === 'rejected' ? usableRes.reason : 'unknown';
    throw err instanceof Error ? err : new Error(String(err));
  }
  return parseDirectCursorModels(payloads);
}

export async function fetchCursorModels(
  accessToken: string,
  opts: { refresh?: boolean; fetchImpl?: FetchLike } = {},
): Promise<SyncedModelEntry[]> {
  if (opts.fetchImpl) {
    return fetchCursorModelsDirect(accessToken, opts.fetchImpl);
  }
  try {
    const plugin = await getCursorPlugin();
    const map = await plugin.provider.models(
      { models: {} },
      { auth: { type: 'oauth', access: accessToken, refresh: 'none', expires: 0 }, refresh: opts.refresh === true },
    );
    const out: SyncedModelEntry[] = [];
    for (const [id, meta] of Object.entries(map || {})) {
      if (!id) continue;
      const ctxRaw = Number(meta?.limit?.context ?? 0);
      const contextWindowTokens = Number.isFinite(ctxRaw) && ctxRaw > 0 ? ctxRaw : inferModelContextWindow(id);
      const variants = meta?.variants && typeof meta.variants === 'object' ? Object.keys(meta.variants) : [];
      const normalizedVariants = new Set(
        variants.map((v) => {
          const low = v.trim().toLowerCase();
          return low === 'off' ? 'none' : low;
        }),
      );
      const matchedEfforts = EFFORTS.filter((e) => normalizedVariants.has(e));
      const efforts =
        matchedEfforts.length > 0 ? [...matchedEfforts] : resolveModelCapabilities(id).efforts;
      out.push({
        id,
        displayName: inferModelDisplayName(id, typeof meta?.name === 'string' ? meta.name : undefined),
        modality: 'chat',
        contextWindowTokens,
        ...(efforts.length > 0 ? { efforts } : {}),
        family: extractModelFamily(id),
        source: 'live',
      });
    }
    if (out.length > 0) return out;
  } catch {
    // Fall back to direct ConnectRPC call
  }
  return fetchCursorModelsDirect(accessToken);
}

export interface NormalizedCursorUsageWindow {
  name: string;
  labelZh?: string;
  usedPercent: number;
  resetsAtMs?: number | null;
  startsAtMs?: number | null;
  spanSec?: number | null;
  unlimited?: boolean;
  display?: string;
}

export interface NormalizedCursorUsage {
  planType: string | null;
  windows: NormalizedCursorUsageWindow[];
  error?: string | null;
}

function cursorWindowZh(name: string): string {
  const low = name.toLowerCase();
  if (low.includes('weekly')) return '本周额度';
  if (low.includes('monthly')) return '本月额度';
  if (low.includes('included')) return '套餐额度';
  if (low.includes('cursor model')) return 'Cursor 模型';
  if (low.includes('other model')) return '第三方模型';
  if (low.includes('on-demand')) return '按量计费';
  if (low.includes('free usage')) return '赠送额度';
  return name;
}

async function fetchCursorUsageDirect(accessToken: string, fetchImpl?: FetchLike): Promise<NormalizedCursorUsage> {
  const [usageRes, planRes] = await Promise.allSettled([
    cursorUnaryPost('aiserver.v1.DashboardService/GetCurrentPeriodUsage', accessToken, {}, fetchImpl, 10_000),
    cursorUnaryPost('aiserver.v1.DashboardService/GetPlanInfo', accessToken, {}, fetchImpl, 10_000),
  ]);
  if (usageRes.status === 'rejected') {
    throw usageRes.reason instanceof Error ? usageRes.reason : new Error(String(usageRes.reason));
  }
  const u = usageRes.value;
  const planInfo = planRes.status === 'fulfilled' ? (planRes.value.planInfo as Record<string, unknown> | undefined) : undefined;
  const isMerged = planRes.status === 'fulfilled' && planRes.value.isMerged === true;
  const planType = typeof planInfo?.planName === 'string' && planInfo.planName.trim() ? planInfo.planName.trim() : null;
  const startsAtMs = parseTimestampMs(u.billingCycleStart);
  const resetsAtMs = parseTimestampMs(u.billingCycleEnd);
  const spanSec = startsAtMs && resetsAtMs && resetsAtMs > startsAtMs ? Math.round((resetsAtMs - startsAtMs) / 1000) : null;
  const planUsage = (u.planUsage && typeof u.planUsage === 'object' ? u.planUsage : u) as Record<string, unknown>;
  const windows: NormalizedCursorUsageWindow[] = [];

  const totalPct = Number(planUsage.totalPercentUsed ?? u.totalPercentUsed);
  const autoPct = Number(planUsage.autoPercentUsed ?? u.autoPercentUsed);
  const apiPct = Number(planUsage.apiPercentUsed ?? u.apiPercentUsed);

  if (isMerged && Number.isFinite(totalPct)) {
    const rawPeriod = planInfo?.includedUsagePeriod;
    const isWeekly = rawPeriod === 'INCLUDED_USAGE_PERIOD_WEEKLY' || rawPeriod === 2;
    const name = isWeekly ? 'Weekly' : 'Included';
    windows.push({
      name,
      labelZh: cursorWindowZh(name),
      usedPercent: Math.max(0, Math.min(100, totalPct)),
      startsAtMs,
      resetsAtMs,
      spanSec: spanSec ?? (isWeekly ? 604_800 : null),
    });
  } else {
    if (Number.isFinite(totalPct)) {
      windows.push({
        name: 'Included',
        labelZh: '套餐额度',
        usedPercent: Math.max(0, Math.min(100, totalPct)),
        startsAtMs,
        resetsAtMs,
        spanSec,
      });
    }
    if (Number.isFinite(autoPct) && autoPct > 0) {
      windows.push({
        name: 'Cursor Models',
        labelZh: 'Cursor 模型',
        usedPercent: Math.max(0, Math.min(100, autoPct)),
        startsAtMs,
        resetsAtMs,
        spanSec,
      });
    }
    if (Number.isFinite(apiPct) && apiPct > 0) {
      windows.push({
        name: 'Other Models',
        labelZh: '第三方模型',
        usedPercent: Math.max(0, Math.min(100, apiPct)),
        startsAtMs,
        resetsAtMs,
        spanSec,
      });
    }
  }

  const onDemand = u.onDemand as Record<string, unknown> | undefined;
  const odUsed = Number(onDemand?.used ?? planUsage?.onDemandSpend ?? NaN);
  const odLimit = Number(onDemand?.limit ?? NaN);
  if (onDemand?.enabled === true && Number.isFinite(odUsed)) {
    if (Number.isFinite(odLimit) && odLimit > 0) {
      windows.push({
        name: 'On-demand',
        labelZh: '按量计费',
        usedPercent: Math.max(0, Math.min(100, (odUsed / odLimit) * 100)),
        display: `$${(odUsed / 100).toFixed(2)} / $${(odLimit / 100).toFixed(2)}`,
        startsAtMs,
        resetsAtMs,
        spanSec,
      });
    } else {
      windows.push({
        name: 'On-demand',
        labelZh: '按量计费',
        usedPercent: 0,
        unlimited: true,
        display: `$${(odUsed / 100).toFixed(2)}`,
        startsAtMs,
        resetsAtMs,
        spanSec,
      });
    }
  }

  return { planType, windows };
}

export async function fetchCursorUsage(
  accessToken: string,
  modelIds: string[],
  fetchImpl?: FetchLike,
): Promise<NormalizedCursorUsage> {
  if (fetchImpl) {
    return fetchCursorUsageDirect(accessToken, fetchImpl);
  }
  try {
    const plugin = await getCursorPlugin();
    const res = await plugin.auth.usage(
      () => Promise.resolve({ type: 'oauth', access: accessToken, refresh: 'none', expires: 0 }),
      { models: Object.fromEntries(modelIds.map((id) => [id, {}])) },
    );
    const windows: NormalizedCursorUsageWindow[] = (res?.windows ?? []).map((w) => {
      const name = String(w.name ?? 'Included');
      const used = Number(w.used ?? 0);
      return {
        name,
        labelZh: cursorWindowZh(name),
        usedPercent: Number.isFinite(used) ? Math.max(0, Math.min(100, used)) : 0,
        startsAtMs: parseTimestampMs(w.starts),
        resetsAtMs: parseTimestampMs(w.resets),
        spanSec: typeof w.span === 'number' && Number.isFinite(w.span) ? w.span : null,
        ...(w.aside ? { unlimited: false } : {}),
        ...(typeof w.display === 'string' && w.display ? { display: w.display } : {}),
      };
    });
    return {
      planType: typeof res?.plan === 'string' && res.plan.trim() ? res.plan.trim() : null,
      windows,
      ...(res?.error ? { error: res.error } : {}),
    };
  } catch {
    return fetchCursorUsageDirect(accessToken);
  }
}

export async function createCursorChatFetch(
  accessToken: string,
  opts: { customFetchImpl?: FetchLike } = {},
): Promise<FetchLike> {
  if (opts.customFetchImpl) {
    return opts.customFetchImpl;
  }
  const plugin = await getCursorPlugin();
  const loaded = await plugin.auth.loader(() =>
    Promise.resolve({ type: 'oauth', access: accessToken, refresh: 'none', expires: 0 }),
  );
  if (typeof loaded?.fetch !== 'function') {
    throw new Error('Cursor bridge loader did not return a fetch adapter');
  }
  return loaded.fetch as FetchLike;
}
