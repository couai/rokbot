import dns from 'node:dns/promises';
import net from 'node:net';
import type { FetchLike } from '../../kernel/providers/types.js';
import { isTransientNetworkError, sleepAbortable } from '../../util/fetch-retry.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  isPrivateOrBlockedIp,
  readBoundedResponseBuffer,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import type { ExternalOAuthResolver } from './config.js';

export const MAX_ERROR_SNIPPET_BYTES = 8 * 1024;
export const DEFAULT_MAX_EXTERNAL_TEXT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_EXTERNAL_JSON_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_EXTERNAL_BUFFER_BYTES = 32 * 1024 * 1024;

const DEFAULT_RETRY_DELAYS_MS = [350, 1000];
const DEFAULT_RATE_LIMIT_DELAYS_MS = [350, 1000];
const DEFAULT_MAX_RETRY_AFTER_MS = 4000;

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;

export interface SafeExternalFetchOptions {
  allowLocalhost?: boolean;
  lookupFn?: DnsLookupFn;
  fetchImpl?: FetchLike;
}

export function isLiteralLoopbackUrl(parsed: URL): boolean {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIP(host) !== 0) {
    return !isPrivateOrBlockedIp(host, true, false) && isPrivateOrBlockedIp(host, false, false);
  }
  return false;
}

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    let res: Response;
    try {
      res = await fetchFn(target, { ...init, redirect: 'error' });
    } catch (err) {
      const causeMsg =
        err && typeof err === 'object' && 'cause' in err && err.cause && typeof err.cause === 'object' && 'message' in err.cause
          ? String((err.cause as { message?: unknown }).message ?? '')
          : '';
      if (/unexpected redirect/i.test(causeMsg)) {
        throw Object.assign(new Error(causeMsg || 'unexpected redirect'), {
          cause: { message: causeMsg || 'unexpected redirect' },
        });
      }
      throw err;
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

async function serializeBodyForPinnedFetch(init: RequestInit): Promise<RequestInit> {
  if (
    init.body instanceof FormData ||
    (typeof Blob !== 'undefined' && init.body instanceof Blob) ||
    init.body instanceof URLSearchParams
  ) {
    const serialized = new Response(init.body);
    const contentType = serialized.headers.get('content-type');
    const headers = new Headers(init.headers);
    if (contentType && !headers.has('content-type')) {
      headers.set('content-type', contentType);
    }
    const bodyBytes = new Uint8Array(await serialized.arrayBuffer());
    return { ...init, headers, body: bodyBytes };
  }
  return init;
}

/**
 * SSRF-guarded fetch wrapper for external services:
 * - Custom test mocks without lookupFn run synchronous URL/literal-IP/protocol checks and enforce redirect: 'error'.
 * - Native fetch (or any call with lookupFn) enforces DNS resolution checks + pinned-IP transport + redirect: 'error'.
 * - Primary endpoints may set allowLocalhost: true (allowing literal loopback only while blocking DNS rebinding to loopback).
 * - Upstream-returned secondary URLs must pass allowLocalhost: false.
 */
export async function safeExternalFetch(
  url: string | URL,
  init: RequestInit = {},
  opts: SafeExternalFetchOptions = {},
): Promise<Response> {
  const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : String(url);
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`Invalid URL: ${urlStr}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL credentials are not allowed');
  }

  const effectiveAllowLocalhost = Boolean(opts.allowLocalhost) && isLiteralLoopbackUrl(parsed);
  const fetchImpl = opts.fetchImpl;
  const isCustomFetch = Boolean(
    fetchImpl &&
      fetchImpl !== (globalThis.fetch as unknown as FetchLike) &&
      fetchImpl !== (NATIVE_FETCH as unknown as FetchLike),
  );
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;

  if (isCustomFetch && !opts.lookupFn && !isMockedDns) {
    assertSafeEndpointUrlSync(urlStr, effectiveAllowLocalhost);
    return await wrapNoRedirectFetch(fetchImpl!)(urlStr, { ...init, redirect: 'error' });
  }

  const { addresses } = await assertSafeFetchAddresses(urlStr, effectiveAllowLocalhost, opts.lookupFn);
  if (isCustomFetch) {
    return await wrapNoRedirectFetch(fetchImpl!)(urlStr, { ...init, redirect: 'error' });
  }

  // Literal loopback IPs (127.x / ::1) require no DNS resolution or IP pinning; using native
  // fetch avoids Node http.request EPIPE races on large FormData uploads to early-closing local servers.
  const normalizedHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (effectiveAllowLocalhost && net.isIP(normalizedHost) !== 0 && !opts.lookupFn) {
    return await wrapNoRedirectFetch(NATIVE_FETCH as unknown as FetchLike)(urlStr, {
      ...init,
      redirect: 'error',
    });
  }

  const pinnedInit = await serializeBodyForPinnedFetch(init);
  const pinnedFetch = createPinnedFetch(addresses, { defaultMethod: pinnedInit.method ?? 'GET' });
  return await pinnedFetch(urlStr, { ...pinnedInit, redirect: 'error' });
}

export function createSafeExternalFetch(opts: SafeExternalFetchOptions = {}): FetchLike {
  return (url, init = {}) => safeExternalFetch(url, init, opts);
}

export function parseRetryAfterMs(
  headers: Headers | undefined,
  fallbackMs: number,
  maxMs = DEFAULT_MAX_RETRY_AFTER_MS,
): number {
  const raw = headers?.get?.('retry-after')?.trim();
  if (!raw) return fallbackMs;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(maxMs, Math.round(sec * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta >= 0) return Math.min(maxMs, delta);
  }
  return fallbackMs;
}

export async function executeExternalFetchWithRetry(
  makeRequest: () => Promise<Response>,
  opts: {
    signal?: AbortSignal;
    delaysMs?: number[];
    retryOn5xx?: boolean;
    retryOn429?: boolean;
    rateLimitDelaysMs?: number[];
    maxRetryAfterMs?: number;
  } = {},
): Promise<Response> {
  const delays = opts.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const rateDelays = opts.rateLimitDelaysMs ?? DEFAULT_RATE_LIMIT_DELAYS_MS;
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  const signal = opts.signal;

  let netAttempt = 0;
  let retried5xx = false;
  let rateAttempt = 0;

  while (true) {
    let resp: Response;
    try {
      resp = await makeRequest();
    } catch (err) {
      if (signal?.aborted || netAttempt >= delays.length || !isTransientNetworkError(err)) {
        throw err;
      }
      const delayMs = delays[netAttempt] ?? 350;
      netAttempt += 1;
      await sleepAbortable(delayMs, signal);
      if (signal?.aborted) throw err;
      continue;
    }

    if (
      opts.retryOn5xx === true &&
      !retried5xx &&
      !signal?.aborted &&
      (resp.status === 502 || resp.status === 503 || resp.status === 504)
    ) {
      retried5xx = true;
      await resp.body?.cancel?.().catch(() => {});
      const delayMs = delays[0] ?? 350;
      await sleepAbortable(delayMs, signal);
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      continue;
    }

    if (
      opts.retryOn429 === true &&
      resp.status === 429 &&
      rateAttempt < rateDelays.length &&
      !signal?.aborted
    ) {
      const waitMs = parseRetryAfterMs(resp.headers, rateDelays[rateAttempt]!, maxRetryAfterMs);
      rateAttempt += 1;
      await resp.body?.cancel?.().catch(() => {});
      await sleepAbortable(waitMs, signal);
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      continue;
    }

    return resp;
  }
}

export async function resolveOAuthWithSignal(
  resolver: ExternalOAuthResolver,
  accountId: string,
  signal: AbortSignal,
  opts?: { forceRefresh?: boolean },
): Promise<Awaited<ReturnType<ExternalOAuthResolver>>> {
  if (signal.aborted) {
    throw signal.reason ?? new Error('Request aborted');
  }
  const oauthPromise = Promise.resolve(resolver(accountId, opts));
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      oauthPromise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('Request aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    oauthPromise.catch(() => {});
  }
}

export function computeCandidateAttemptTimeoutMs(
  remainingMs: number,
  remainingCandidates: number,
  opts: { maxSingleMs?: number; maxMultiMs?: number; minMultiMs?: number } = {},
): number {
  const maxSingleMs = opts.maxSingleMs ?? 90_000;
  const maxMultiMs = opts.maxMultiMs ?? 75_000;
  const minMultiMs = opts.minMultiMs ?? 25_000;
  if (remainingCandidates <= 1) {
    return Math.max(100, Math.min(maxSingleMs, remainingMs));
  }
  return Math.max(
    100,
    Math.min(remainingMs, Math.min(maxMultiMs, Math.max(minMultiMs, Math.floor(remainingMs * 0.7)))),
  );
}

export async function readErrorSnippet(
  resp: Response,
  maxBytes = MAX_ERROR_SNIPPET_BYTES,
): Promise<string> {
  try {
    const { text } = await readBoundedResponseText(resp, maxBytes, { throwOnExceed: false });
    return text.replace(/\s+/g, ' ').trim().slice(0, 200);
  } catch {
    await resp.body?.cancel?.().catch(() => {});
    return '';
  }
}

export async function readBoundedExternalBuffer(
  resp: Response,
  maxBytes = DEFAULT_MAX_EXTERNAL_BUFFER_BYTES,
  label = 'External response',
): Promise<Buffer> {
  const declaredLen = Number(resp.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    throw new Error(`${label} exceeds maximum size (${maxBytes} bytes)`);
  }
  const { buffer } = await readBoundedResponseBuffer(resp, maxBytes, {
    throwOnExceed: true,
    label,
  });
  return buffer;
}

export async function readBoundedExternalText(
  resp: Response,
  maxBytes = DEFAULT_MAX_EXTERNAL_TEXT_BYTES,
  label = 'External response',
): Promise<string> {
  const declaredLen = Number(resp.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    throw new Error(`${label} exceeds maximum size (${maxBytes} bytes)`);
  }
  const { text } = await readBoundedResponseText(resp, maxBytes, {
    throwOnExceed: true,
    label,
  });
  return text;
}

export async function readBoundedExternalJson<T = unknown>(
  resp: Response,
  maxBytes = DEFAULT_MAX_EXTERNAL_JSON_BYTES,
  label = 'External JSON response',
): Promise<T> {
  const text = await readBoundedExternalText(resp, maxBytes, label);
  return JSON.parse(text) as T;
}

export function isResponseSizeLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /exceeds maximum size/i.test(msg);
}
