import { HttpError } from './security.mjs';
export function internalHostClient(url, token) {
  return async (method, args, { signal } = {}) => {
    if (!/^[A-Za-z][A-Za-z0-9]+$/.test(method)) throw new Error('Invalid Host method');
    const manualSummary = method === 'localApplicationRpc' && (args?.action === 'rokbot.manual-summary' || args?.action === 'rokbot.context.compact');
    const response = await fetch(new URL(`/api/${method}`, url), { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(args), signal: signal ?? AbortSignal.timeout(manualSummary || method.startsWith('importLocalMigration') ? 300000 : method === 'localApplicationRpc' ? 110000 : 30000) });
    const result = await response.json();
    if (!response.ok) throw new HttpError(response.status, result.error ?? 'Host request failed');
    return result;
  };
}

/**
 * Subscribe to the Host's internal SSE `/events` stream over loopback HTTP.
 * Parses `data: <json>` frames and passes each parsed object to `onEvent`.
 */
export function internalHostEvents(url, token) {
  return async ({ signal, onEvent } = {}) => {
    if (typeof onEvent !== 'function') return;
    const response = await fetch(new URL('/events', url), {
      method: 'GET',
      redirect: 'error',
      headers: {
        accept: 'text/event-stream',
        'accept-encoding': 'identity',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(response.status || 502, 'Host event stream unavailable');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const flushLines = (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          onEvent(JSON.parse(raw));
        } catch {}
      }
    };
    try {
      while (true) {
        if (signal?.aborted) break;
        const { value, done } = await reader.read();
        if (done) break;
        flushLines(decoder.decode(value, { stream: true }));
      }
      const rest = decoder.decode();
      if (rest) flushLines(`${rest}\n`);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
}
