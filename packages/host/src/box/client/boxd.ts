import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import { createCooperativeToolSignal } from '../../kernel/engine/tool-timeout-policy.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { sha256Hex } from '../../util/ids.js';
import {
  assertSafeFetchAddresses,
  createPinnedFetch,
  isPrivateOrBlockedIp,
  readBoundedResponseBuffer,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import { BoxdError, type BoxdExecRequest, type BoxdExecResult, type BoxdFork } from '../boxd-types.js';
import { MAX_CHUNK_BYTES } from '../local/files.js';
import type { BoxClientLike } from '../host-local-box.js';
import type { BoxdEndpoint } from './types.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;

export const MAX_BOX_READ_CHUNK_BYTES = MAX_CHUNK_BYTES;
export const MAX_BOXD_STREAM_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_BOXD_SCREENSHOT_BYTES = 32 * 1024 * 1024;
const MAX_BOXD_JSON_RESPONSE_BYTES = 24 * 1024 * 1024;

function isMetadataTargetUrl(parsed: URL): boolean {
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) return true;
  if (host === 'metadata' || host === 'metadata.google.internal') return true;
  if (host === '169.254.169.254') return true;
  if (net.isIP(host) !== 0 && isPrivateOrBlockedIp(host, true, true)) return true;
  return false;
}

function wrapNoRedirectBoxdFetch(fetchFn: typeof fetch): typeof fetch {
  return async (input, init = {}) => {
    const res = await fetchFn(input, { ...init, redirect: 'error' });
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new BoxdError(400, 'redirect_blocked', `unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

export function isTransportError(err: unknown): boolean {
  if (!err || err instanceof BoxdError) return false;
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } };
  const code = String(e.code ?? e.cause?.code ?? '').toUpperCase();
  const transportCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
  ]);
  if (transportCodes.has(code)) return true;
  const msg = `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  if (/ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|fetch failed/i.test(msg)) return true;
  if (err instanceof TypeError && /fetch failed|network|socket|connect/i.test(msg)) return true;
  return false;
}

export class BoxdClient implements BoxClientLike {
  constructor(
    private readonly endpoint: BoxdEndpoint & { privateNetwork?: boolean },
    private readonly fetchImpl: typeof fetch = fetch,
    readonly forkId?: string,
    private readonly lookupFn?: DnsLookupFn,
  ) {}

  get endpointUrl(): string {
    return this.endpoint.execBaseUrl;
  }

  private async resolveSafeFetch(rawUrl: string): Promise<typeof fetch> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new BoxdError(400, 'invalid_url', `Invalid boxd URL: ${rawUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BoxdError(400, 'invalid_url', `Unsupported boxd protocol: ${parsed.protocol}`);
    }
    if (isMetadataTargetUrl(parsed)) {
      throw new BoxdError(403, 'ssrf_blocked', `SSRF blocked boxd host: ${parsed.hostname}`);
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
    const isLiteralIp = net.isIP(host) !== 0;
    const customFetch = this.fetchImpl !== NATIVE_FETCH && this.fetchImpl !== globalThis.fetch;
    const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
    const allowPrivate = this.endpoint.privateNetwork === true;

    if (allowPrivate && isLiteralIp) {
      return wrapNoRedirectBoxdFetch(this.fetchImpl);
    }

    if (!customFetch || this.lookupFn || isMockedDns) {
      try {
        let addresses: LookupAddress[];
        if (allowPrivate && host === 'host.docker.internal') {
          const resolved = this.lookupFn ? await this.lookupFn(host) : await dns.lookup(host, { all: true });
          if (resolved.length === 0) {
            throw new Error(`Unable to resolve host: ${host}`);
          }
          addresses = [];
          for (const entry of resolved) {
            if (isPrivateOrBlockedIp(entry.address, true, true)) {
              throw new Error(`SSRF blocked resolved IP ${entry.address} for host ${host}`);
            }
            const family = entry.family === 4 || entry.family === 6 ? entry.family : net.isIPv6(entry.address) ? 6 : 4;
            addresses.push({ address: entry.address, family });
          }
        } else {
          ({ addresses } = await assertSafeFetchAddresses(rawUrl, allowPrivate, this.lookupFn, allowPrivate));
        }
        return customFetch
          ? wrapNoRedirectBoxdFetch(this.fetchImpl)
          : wrapNoRedirectBoxdFetch(createPinnedFetch(addresses) as typeof fetch);
      } catch (err) {
        throw new BoxdError(403, 'ssrf_blocked', err instanceof Error ? err.message : String(err));
      }
    }
    return wrapNoRedirectBoxdFetch(this.fetchImpl);
  }

  private async readBoundedJson(res: Response): Promise<{ parsed: unknown; text: string }> {
    const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_BOXD_JSON_RESPONSE_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      throw new BoxdError(
        413,
        'too_large',
        `boxd response exceeds maximum size (${contentLength} bytes > ${MAX_BOXD_JSON_RESPONSE_BYTES} bytes)`,
      );
    }
    let text: string;
    try {
      if (!res.body && typeof res.arrayBuffer !== 'function' && typeof res.text === 'function') {
        text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_BOXD_JSON_RESPONSE_BYTES) {
          throw new BoxdError(
            413,
            'too_large',
            `boxd response exceeds maximum size (${MAX_BOXD_JSON_RESPONSE_BYTES} bytes)`,
          );
        }
      } else {
        ({ text } = await readBoundedResponseText(res, MAX_BOXD_JSON_RESPONSE_BYTES, {
          throwOnExceed: true,
          label: 'boxd response',
        }));
      }
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      if (err instanceof Error && err.message.includes('exceeds maximum size')) {
        throw new BoxdError(413, 'too_large', err.message);
      }
      throw err;
    }
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { parsed, text };
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = { ...extra };
    if (this.endpoint.token) {
      out.Authorization = `Bearer ${this.endpoint.token}`;
    }
    if (this.endpoint.edgeCookie) {
      out.Cookie = this.endpoint.edgeCookie;
    }
    return out;
  }

  private async requestJson<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
    const url = `${base.replace(/\/+$/, '')}${path}`;
    const safeFetch = await this.resolveSafeFetch(url);
    const isReadMethod = !init.method || init.method.toUpperCase() === 'GET';
    const res = await fetchWithTransientRetry(
      safeFetch,
      url,
      {
        ...init,
        redirect: 'error',
        headers: {
          ...this.authHeaders(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
      },
      {
        delaysMs: isReadMethod ? [250, 750] : [250],
        signal: init.signal ?? undefined,
      },
    );
    const { parsed } = await this.readBoundedJson(res);
    if (!res.ok) {
      const errObj =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? (parsed as { error?: { code?: string; message?: string } }).error
          : undefined;
      throw new BoxdError(
        res.status,
        errObj?.code ?? 'internal',
        errObj?.message ?? `boxd HTTP ${res.status}`,
      );
    }
    return parsed as T;
  }

  async health(authenticated = true, timeoutMs = 2500): Promise<Record<string, unknown>> {
    const url = `${this.endpoint.execBaseUrl.replace(/\/+$/, '')}/health`;
    const safeFetch = await this.resolveSafeFetch(url);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {};
      if (this.endpoint.edgeCookie) {
        headers.Cookie = this.endpoint.edgeCookie;
      }
      if (authenticated && this.endpoint.token) {
        headers.Authorization = `Bearer ${this.endpoint.token}`;
      }
      const res = await safeFetch(url, {
        headers,
        redirect: 'error',
        signal: ac.signal,
      });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new BoxdError(res.status, 'unavailable', `health HTTP ${res.status}`);
      }
      const { parsed } = await this.readBoundedJson(res);
      return (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  async exec(req: BoxdExecRequest, signal?: AbortSignal): Promise<BoxdExecResult> {
    const httpTimeoutMs = Math.max(30_000, (req.timeoutMs ?? 120_000) + 30_000);
    const coop = createCooperativeToolSignal(signal, httpTimeoutMs, 'Box exec timed out');
    try {
      return await this.requestJson<BoxdExecResult>(this.endpoint.execBaseUrl, '/v1/exec', {
        method: 'POST',
        body: JSON.stringify(req),
        signal: coop.signal,
      });
    } finally {
      coop.dispose();
    }
  }

  async *execStream(req: BoxdExecRequest, signal?: AbortSignal): AsyncIterable<Record<string, unknown>> {
    const url = `${this.endpoint.execBaseUrl.replace(/\/+$/, '')}/v1/exec/stream`;
    const safeFetch = await this.resolveSafeFetch(url);
    const res = await safeFetch(url, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(req),
      redirect: 'error',
      signal,
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel?.().catch(() => {});
      throw new BoxdError(res.status, 'internal', `exec/stream HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          if (idx > MAX_BOXD_STREAM_LINE_BYTES) {
            throw new BoxdError(
              413,
              'too_large',
              `exec/stream line exceeds maximum size (${MAX_BOXD_STREAM_LINE_BYTES} bytes)`,
            );
          }
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) yield JSON.parse(line) as Record<string, unknown>;
        }
        if (buf.length > MAX_BOXD_STREAM_LINE_BYTES) {
          throw new BoxdError(
            413,
            'too_large',
            `exec/stream line exceeds maximum size (${MAX_BOXD_STREAM_LINE_BYTES} bytes)`,
          );
        }
      }
      buf += dec.decode();
      if (buf.length > MAX_BOXD_STREAM_LINE_BYTES) {
        throw new BoxdError(
          413,
          'too_large',
          `exec/stream line exceeds maximum size (${MAX_BOXD_STREAM_LINE_BYTES} bytes)`,
        );
      }
      if (buf.trim()) yield JSON.parse(buf.trim()) as Record<string, unknown>;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async cancelExec(id: string, signal: 'TERM' | 'KILL' = 'TERM'): Promise<{ ok: boolean }> {
    return this.requestJson(this.endpoint.execBaseUrl, `/v1/exec/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ signal }),
    });
  }

  async statFile(filePath: string, hash = false): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ path: filePath, ...(hash ? { hash: '1' } : {}) });
    return this.requestJson(this.endpoint.execBaseUrl, `/v1/files/stat?${qs}`);
  }

  async listFiles(dirPath: string, hidden = false): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ path: dirPath, ...(hidden ? { hidden: '1' } : {}) });
    return this.requestJson(this.endpoint.execBaseUrl, `/v1/files/list?${qs}`);
  }

  async readFileChunk(filePath: string, offset = 0, length = 1048576): Promise<{
    path: string;
    offset: number;
    length: number;
    size: number;
    eof: boolean;
    data: string;
    sha256: string;
  }> {
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const rawLength = typeof length === 'number' && !Number.isNaN(length) ? Math.floor(length) : 1048576;
    const safeLength = Math.max(1, Math.min(MAX_BOX_READ_CHUNK_BYTES, rawLength));
    return this.requestJson(this.endpoint.execBaseUrl, '/v1/files/read', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, offset: safeOffset, length: safeLength }),
    });
  }

  async writeFileChunk(params: {
    path: string;
    offset: number;
    data: string;
    sha256?: string;
    truncate?: boolean;
    mkdirs?: boolean;
    final?: boolean;
    fileSha256?: string;
  }): Promise<Record<string, unknown>> {
    const chunkSha = params.sha256 ?? sha256Hex(Buffer.from(params.data, 'base64'));
    return this.requestJson(this.endpoint.execBaseUrl, '/v1/files/write', {
      method: 'POST',
      body: JSON.stringify({ ...params, sha256: chunkSha }),
    });
  }

  async screenshot(format: 'png' | 'jpeg' = 'png', quality = 80, scale = 1): Promise<{
    bytes: Buffer;
    contentType: string;
    width: number;
    height: number;
  }> {
    const qs = new URLSearchParams({
      format,
      quality: String(quality),
      scale: String(scale),
    });
    const url = `${this.endpoint.windowBaseUrl.replace(/\/+$/, '')}/v1/screenshot?${qs}`;
    const safeFetch = await this.resolveSafeFetch(url);
    const res = await fetchWithTransientRetry(
      safeFetch,
      url,
      { headers: this.authHeaders(), redirect: 'error' },
      { delaysMs: [250, 750] },
    );
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new BoxdError(res.status, 'unavailable', `screenshot HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_BOXD_SCREENSHOT_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      throw new BoxdError(
        413,
        'too_large',
        `boxd screenshot exceeds maximum size (${contentLength} bytes > ${MAX_BOXD_SCREENSHOT_BYTES} bytes)`,
      );
    }
    let bytes: Buffer;
    try {
      ({ buffer: bytes } = await readBoundedResponseBuffer(res, MAX_BOXD_SCREENSHOT_BYTES, {
        throwOnExceed: true,
        label: 'boxd screenshot',
      }));
    } catch (err) {
      if (err instanceof BoxdError) throw err;
      if (err instanceof Error && err.message.includes('exceeds maximum size')) {
        throw new BoxdError(413, 'too_large', err.message);
      }
      throw err;
    }
    return {
      bytes,
      contentType: res.headers.get('content-type') ?? `image/${format}`,
      width: Number(res.headers.get('x-screen-width') ?? '1280'),
      height: Number(res.headers.get('x-screen-height') ?? '800'),
    };
  }

  async windowAction(route: string, body?: Record<string, unknown>, method?: 'GET' | 'POST'): Promise<Record<string, unknown>> {
    return this.requestJson(this.endpoint.windowBaseUrl, route, {
      method: method ?? (body ? 'POST' : 'GET'),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async screenInfo(): Promise<{ display: string; width: number; height: number }> {
    return this.requestJson<{ display: string; width: number; height: number }>(
      this.endpoint.windowBaseUrl,
      '/v1/screen',
    );
  }

  async listWindows(): Promise<{ windows: Record<string, unknown>[] }> {
    return this.requestJson<{ windows: Record<string, unknown>[] }>(this.endpoint.windowBaseUrl, '/v1/windows');
  }

  async focusWindow(id: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(
      this.endpoint.windowBaseUrl,
      `/v1/windows/${encodeURIComponent(id)}/focus`,
      { method: 'POST' },
    );
  }

  async mkdir(dirPath: string, parents = true): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(this.endpoint.execBaseUrl, '/v1/files/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath, parents }),
    });
  }

  async removeFile(filePath: string, recursive = false): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(this.endpoint.execBaseUrl, '/v1/files/remove', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, recursive }),
    });
  }

  async createFork(opts: { name?: string; gui?: boolean; width?: number; height?: number } = {}): Promise<BoxdFork> {
    return this.requestJson<BoxdFork>(this.endpoint.execBaseUrl, '/v1/forks', {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  }

  async listForks(): Promise<{ forks: BoxdFork[] }> {
    return this.requestJson<{ forks: BoxdFork[] }>(this.endpoint.execBaseUrl, '/v1/forks');
  }

  async deleteFork(id: number, purge = false): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(
      this.endpoint.execBaseUrl,
      `/v1/forks/${id}${purge ? '?purge=1' : ''}`,
      { method: 'DELETE' },
    );
  }

  async parkFork(id: number, parked = true): Promise<BoxdFork & { parked?: boolean }> {
    return this.requestJson<BoxdFork & { parked?: boolean }>(
      this.endpoint.execBaseUrl,
      `/v1/forks/${id}/park`,
      { method: 'POST', body: JSON.stringify({ parked }) },
    );
  }

  async clipboardGet(): Promise<{ text: string }> {
    return this.requestJson<{ text: string }>(this.endpoint.windowBaseUrl, '/v1/clipboard');
  }

  async clipboardSet(text: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(this.endpoint.windowBaseUrl, '/v1/clipboard', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
  }

  async setTimezone(timezone: string): Promise<{ ok: boolean; timezone: string }> {
    return this.requestJson<{ ok: boolean; timezone: string }>(this.endpoint.execBaseUrl, '/v1/system/timezone', {
      method: 'POST',
      body: JSON.stringify({ timezone }),
    });
  }

  async doctor(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(this.endpoint.execBaseUrl, '/v1/doctor');
  }
}
