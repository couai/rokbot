import { assertSafeFetchUrl, type DnsLookupFn } from '../../../util/ssrf.js';

export type FetchFn = typeof fetch;

export function combinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const clamped = Math.min(30_000, Math.max(200, timeoutMs || 15_000));
  const timer = AbortSignal.timeout(clamped);
  if (!external) return timer;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([external, timer]);
  }
  return timer;
}

export async function safeJsonRequest(params: {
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
