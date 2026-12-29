import type { FetchLike } from '../kernel/providers/types.js';

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'EPROTO',
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
]);

const TRANSIENT_NETWORK_MSG_RE =
  /fetch failed|socket disconnected|before secure TLS connection|TLS|ECONNRESET|EPIPE|ETIMEDOUT|other side closed|network error|socket hang up/i;

export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    if (typeof err === 'string') return TRANSIENT_NETWORK_MSG_RE.test(err);
    return false;
  }
  const e = err as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    cause?: { code?: unknown; message?: unknown; name?: unknown } | null;
  };
  const name = typeof e.name === 'string' ? e.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return false;
  const causeName = typeof e.cause?.name === 'string' ? e.cause.name : '';
  if (causeName === 'AbortError' || causeName === 'TimeoutError') return false;
  const causeMsg = typeof e.cause?.message === 'string' ? e.cause.message : '';
  if (/unexpected redirect/i.test(causeMsg)) return false;

  const codes = [
    typeof e.code === 'string' ? e.code.toUpperCase() : '',
    typeof e.cause?.code === 'string' ? e.cause.code.toUpperCase() : '',
  ].filter(Boolean);
  for (const code of codes) {
    if (TRANSIENT_NETWORK_CODES.has(code)) return true;
    if (code.startsWith('ERR_SSL_') || code.startsWith('UND_ERR_')) return true;
  }

  const msg = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.cause?.message === 'string' ? e.cause.message : ''}`;
  return TRANSIENT_NETWORK_MSG_RE.test(msg);
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function retryTransientAsync<T>(
  fn: () => Promise<T>,
  opts: { delaysMs?: number[]; signal?: AbortSignal } = {},
): Promise<T> {
  const delays = opts.delaysMs ?? [350, 1000];
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (opts.signal?.aborted || attempt >= delays.length || !isTransientNetworkError(err)) {
        throw err;
      }
      const delayMs = delays[attempt] ?? 350;
      attempt += 1;
      await sleepAbortable(delayMs, opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}

export async function fetchWithTransientRetry(
  fetchFn: FetchLike,
  url: string | URL,
  init: RequestInit = {},
  opts: { delaysMs?: number[]; signal?: AbortSignal; retryOn5xx?: boolean } = {},
): Promise<Response> {
  const delays = opts.delaysMs ?? [350, 1000];
  const signal = opts.signal ?? init.signal ?? undefined;
  let netAttempt = 0;
  let retried5xx = false;

  const targetUrl = typeof url === 'string' ? url : url.toString();

  while (true) {
    try {
      const resp = await fetchFn(targetUrl, init);
      if (
        opts.retryOn5xx === true &&
        !retried5xx &&
        !signal?.aborted &&
        (resp.status === 502 || resp.status === 503 || resp.status === 504)
      ) {
        retried5xx = true;
        // Drain body cleanly to avoid leaking sockets
        await resp.body?.cancel?.().catch(() => {});
        const delayMs = delays[0] ?? 350;
        await sleepAbortable(delayMs, signal);
        if (signal?.aborted) return resp;
        continue;
      }
      return resp;
    } catch (err) {
      if (signal?.aborted || netAttempt >= delays.length || !isTransientNetworkError(err)) {
        throw err;
      }
      const delayMs = delays[netAttempt] ?? 350;
      netAttempt += 1;
      await sleepAbortable(delayMs, signal);
      if (signal?.aborted) throw err;
    }
  }
}
