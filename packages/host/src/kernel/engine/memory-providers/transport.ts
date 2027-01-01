import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../../util/ssrf.js';

export type FetchFn = typeof fetch;

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_EXTERNAL_MEMORY_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS = 15_000;

function isDnsResolutionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/SSRF blocked|Invalid URL|Unsupported URL protocol|Missing URL hostname/i.test(msg)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  return (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ETIMEOUT' ||
    code === 'ESERVFAIL' ||
    code === 'EREFUSED' ||
    /Unable to resolve host/i.test(msg)
  );
}

const MAX_EXTERNAL_MEMORY_TIMEOUT_MS = 120_000;

export function errorTagFromException(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; name?: unknown };
    if (typeof e.code === 'string' && e.code.trim()) return e.code.trim();
    if (typeof e.name === 'string' && e.name.trim()) return e.name.trim();
  }
  return err instanceof Error && err.name ? err.name : 'unknown_error';
}

export function combinedSignal(timeoutMs: number = DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS, external?: AbortSignal): AbortSignal {
  const raw = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_EXTERNAL_MEMORY_TIMEOUT_MS;
  const clamped = Math.min(MAX_EXTERNAL_MEMORY_TIMEOUT_MS, Math.max(200, raw));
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
  timeoutMs?: number;
  allowLocalhost: boolean;
  allowPrivateNetworks?: boolean;
  signal?: AbortSignal;
  fetchImpl?: FetchFn;
  lookupFn?: DnsLookupFn;
}): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  const activeFetch = params.fetchImpl ?? globalThis.fetch;
  const isCustomOrMockedFetch = activeFetch !== NATIVE_FETCH && activeFetch !== globalThis.fetch;
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
  const allowPrivate = Boolean(params.allowPrivateNetworks);
  assertSafeEndpointUrlSync(params.url, params.allowLocalhost, allowPrivate);

  let addresses: LookupAddress[] = [];
  if (!isCustomOrMockedFetch || params.lookupFn || isMockedDns) {
    addresses = (await assertSafeFetchAddresses(params.url, params.allowLocalhost, params.lookupFn, allowPrivate)).addresses;
  } else {
    try {
      addresses = (await assertSafeFetchAddresses(params.url, params.allowLocalhost, undefined, allowPrivate)).addresses;
    } catch (err) {
      if (!isDnsResolutionError(err)) throw err;
    }
  }

  const transportFetch: FetchFn =
    !isCustomOrMockedFetch && addresses.length > 0
      ? (createPinnedFetch(addresses) as FetchFn)
      : activeFetch;
  const res = await transportFetch(params.url, {
    method: params.method,
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...params.headers,
    },
    ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
    signal: combinedSignal(params.timeoutMs, params.signal),
  });
  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
    await res.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
      cause: { message: 'unexpected redirect' },
    });
  }
  const { text } = await readBoundedResponseText(res, MAX_EXTERNAL_MEMORY_RESPONSE_BYTES, {
    throwOnExceed: true,
    label: 'External memory response',
  });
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
