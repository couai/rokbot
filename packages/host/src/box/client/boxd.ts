import { createCooperativeToolSignal } from '../../kernel/engine/tool-timeout-policy.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { sha256Hex } from '../../util/ids.js';
import { BoxdError, type BoxdExecRequest, type BoxdExecResult, type BoxdFork } from '../boxd-types.js';
import type { BoxClientLike } from '../host-local-box.js';
import type { BoxdEndpoint } from './types.js';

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
    private readonly endpoint: BoxdEndpoint,
    private readonly fetchImpl: typeof fetch = fetch,
    readonly forkId?: string,
  ) {}

  get endpointUrl(): string {
    return this.endpoint.execBaseUrl;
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
    const isReadMethod = !init.method || init.method.toUpperCase() === 'GET';
    const res = await fetchWithTransientRetry(
      this.fetchImpl,
      url,
      {
        ...init,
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
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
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
      const res = await this.fetchImpl(url, {
        headers,
        signal: ac.signal,
      });
      if (!res.ok) throw new BoxdError(res.status, 'unavailable', `health HTTP ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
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
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(req),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new BoxdError(res.status, 'internal', `exec/stream HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) yield JSON.parse(line) as Record<string, unknown>;
      }
    }
    if (buf.trim()) yield JSON.parse(buf.trim()) as Record<string, unknown>;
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
    return this.requestJson(this.endpoint.execBaseUrl, '/v1/files/read', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, offset, length }),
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
    const res = await fetchWithTransientRetry(
      this.fetchImpl,
      url,
      { headers: this.authHeaders() },
      { delaysMs: [250, 750] },
    );
    if (!res.ok) throw new BoxdError(res.status, 'unavailable', `screenshot HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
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
