import http from 'node:http';
import https from 'node:https';

const PROBE_TIMEOUT_MS = 1_500;
export const RPC_TIMEOUT_MS = 8_000;
export const MAX_AGY_RPC_RESPONSE_BYTES = 16 * 1024 * 1024;

function readCappedResponseText(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  maxBytes: number,
  onDone: (text: string) => void,
  onError: (err: Error) => void,
): void {
  let settled = false;
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    res.destroy();
    req.destroy();
    onError(err);
  };
  const declared = Number(res.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    fail(new Error(`RPC response exceeded ${maxBytes} bytes`));
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  res.on('data', (c: Buffer) => {
    if (settled) return;
    total += c.length;
    if (total > maxBytes) {
      chunks.length = 0;
      fail(new Error(`RPC response exceeded ${maxBytes} bytes`));
      return;
    }
    chunks.push(c);
  });
  res.on('end', () => {
    if (settled) return;
    settled = true;
    onDone(Buffer.concat(chunks).toString('utf8'));
  });
  res.on('error', fail);
}

export interface AgyHttpJsonResult {
  status: number;
  data: Record<string, unknown>;
  contentType?: string;
}

export interface ConnectRpcError extends Error {
  status?: number;
  rpcCode?: string;
}

function parseJsonResponse(
  text: string,
  statusCode: number,
  targetUrl: string,
): { parsed: Record<string, unknown> | null; isHtml: boolean; parseError?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { parsed: {}, isHtml: false };
  if (/^<!doctype html|^<html/i.test(trimmed)) return { parsed: null, isHtml: true };
  try {
    const val = JSON.parse(trimmed) as unknown;
    return {
      parsed: val && typeof val === 'object' && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : { value: val },
      isHtml: false,
    };
  } catch {
    return {
      parsed: null,
      isHtml: false,
      parseError: `Invalid JSON from ${targetUrl} (HTTP ${statusCode})`,
    };
  }
}

export function httpGetJson(
  baseUrl: string,
  reqPath: string,
  timeoutMs = PROBE_TIMEOUT_MS,
  maxResponseBytes = MAX_AGY_RPC_RESPONSE_BYTES,
): Promise<AgyHttpJsonResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        readCappedResponseText(
          req,
          res,
          maxResponseBytes,
          (text) => {
            if (settled) return;
            settled = true;
            const status = res.statusCode ?? 0;
            const { parsed, isHtml, parseError } = parseJsonResponse(text, status, u.toString());
            if (status === 503 && isHtml) {
              reject(new Error('Antigravity desktop hub is offline'));
              return;
            }
            if (parseError) {
              reject(new Error(parseError));
              return;
            }
            if (isHtml) {
              reject(new Error(`Unexpected HTML response from ${u.pathname} (HTTP ${status})`));
              return;
            }
            resolve({ status, data: parsed ?? {} });
          },
          fail,
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('probe timeout')));
    req.on('error', fail);
    req.end();
  });
}

export function httpPostJson(
  baseUrl: string,
  reqPath: string,
  bodyObj: unknown,
  timeoutMs = 4_000,
  extraHeaders: Record<string, string> = {},
  maxResponseBytes = MAX_AGY_RPC_RESPONSE_BYTES,
): Promise<AgyHttpJsonResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const payload = Buffer.from(JSON.stringify(bodyObj ?? {}), 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          ...extraHeaders,
        },
      },
      (res) => {
        readCappedResponseText(
          req,
          res,
          maxResponseBytes,
          (text) => {
            if (settled) return;
            settled = true;
            const status = res.statusCode ?? 0;
            const { parsed, isHtml } = parseJsonResponse(text, status, u.toString());
            if (isHtml) {
              resolve({
                status,
                data: { raw: text, isHtml: true },
                contentType: String(res.headers['content-type'] ?? ''),
              });
              return;
            }
            resolve({
              status,
              data: parsed ?? { raw: text },
              contentType: String(res.headers['content-type'] ?? ''),
            });
          },
          fail,
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', fail);
    req.write(payload);
    req.end();
  });
}

export type AgyConnectRpcFn = (
  servicePath: string,
  payload?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<Record<string, unknown>>;

/**
 * Validate a Connect-RPC JSON response from HTTP or Tunnel transport and throw
 * a normalized ConnectRpcError on non-2xx or HTML offline responses.
 */
export function assertConnectRpcResponse(
  servicePath: string,
  status: number,
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const rawText = typeof data?.raw === 'string' ? data.raw.trim() : '';
  const isHtml = Boolean(data?.isHtml) || (rawText.length > 0 && /^<!doctype html|^<html/i.test(rawText));
  if (status === 503 || isHtml) {
    const err = new Error('Antigravity desktop hub is offline') as ConnectRpcError;
    err.status = status || 503;
    throw err;
  }
  if (status < 200 || status >= 300) {
    const code = typeof data?.code === 'string' ? data.code : '';
    const msg =
      typeof data?.message === 'string'
        ? data.message
        : typeof data?.error === 'string'
          ? data.error
          : rawText || `HTTP ${status}`;
    const detail = code && !msg.includes(code) ? `${code}: ${msg}` : msg;
    const err = new Error(`Antigravity RPC ${servicePath} failed: ${detail}`) as ConnectRpcError;
    err.status = status;
    if (code) err.rpcCode = code;
    throw err;
  }
  return data ?? {};
}

export type AgyRpcEndpoint = string | AgyConnectRpcFn;

export function asConnectRpc(endpoint: AgyRpcEndpoint): AgyConnectRpcFn {
  return typeof endpoint === 'string' ? createHttpConnectRpc(endpoint) : endpoint;
}

export function createHttpConnectRpc(baseUrl: string): AgyConnectRpcFn {
  return (servicePath, payload = {}, timeoutMs = RPC_TIMEOUT_MS) =>
    callConnectRpc(baseUrl, servicePath, payload, timeoutMs);
}

export async function callConnectRpc(
  endpoint: AgyRpcEndpoint,
  servicePath: string,
  payload: Record<string, unknown> = {},
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  if (typeof endpoint === 'function') return endpoint(servicePath, payload, timeoutMs);
  const res = await httpPostJson(endpoint, servicePath, payload, timeoutMs, {
    'Connect-Protocol-Version': '1',
  });
  return assertConnectRpcResponse(servicePath, res.status, res.data);
}
