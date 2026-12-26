import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly headers?: Record<string, string>,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (msg: string) => new HttpError(400, msg);
export const notFound = (msg = 'not found') => new HttpError(404, msg);
export const forbidden = (msg = 'forbidden') => new HttpError(403, msg);
export const unauthorized = (msg = 'unauthorized') => new HttpError(401, msg);
export const conflict = (msg = 'conflict') => new HttpError(409, msg);

export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? '0');
  if (declared > limit) throw new HttpError(413, 'payload too large');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > limit) throw new HttpError(413, 'payload too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const buf = await readBody(req, limit);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw badRequest('invalid JSON body');
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body === undefined ? null : body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function cookie(
  name: string,
  value: string,
  opts: { maxAgeSec?: number; path?: string; httpOnly?: boolean; sameSite?: 'Strict' | 'Lax' | 'None'; secure?: boolean } = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path ?? '/'}`, `SameSite=${opts.sameSite ?? 'Strict'}`];
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  if (opts.maxAgeSec !== undefined) parts.push(`Max-Age=${opts.maxAgeSec}`);
  return parts.join('; ');
}

export function isHttpsRequest(req: IncomingMessage): boolean {
  const xf = req.headers['x-forwarded-proto'];
  if (typeof xf === 'string' && xf.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

/**
 * Validates HTTP `Origin` against the request `Host` (same-origin), loopback origins,
 * native app shells (`app://`, `capacitor://`, `file://`), or configured `ROKBOT_CORS_ORIGINS`.
 */
export function resolveAllowedCorsOrigin(req: IncomingMessage, extraAllowlist: readonly string[] = []): string | null {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return null;
  const origin = rawOrigin.trim();
  if (origin === 'null') return null;

  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  try {
    const parsed = new URL(origin);
    if (
      parsed.protocol === 'app:' ||
      parsed.protocol === 'rokbot-app:' ||
      parsed.protocol === 'capacitor:' ||
      parsed.protocol === 'file:'
    ) {
      return origin;
    }
    if (hostHeader && parsed.host.toLowerCase() === hostHeader) {
      return origin;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]') {
      return origin;
    }
  } catch {
    return null;
  }

  const configured = (process.env.ROKBOT_CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const allowed of [...extraAllowlist, ...configured]) {
    if (allowed === origin) return origin;
  }
  return null;
}

/** Ensures browser `Origin` (when present) matches host/loopback for sensitive mutations. */
export function assertSafeMutationOrigin(req: IncomingMessage): void {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return;
  if (!resolveAllowedCorsOrigin(req)) {
    throw forbidden('origin not allowed');
  }
}

/* ------------------------------ arg helpers ------------------------------ */

export type Args = Record<string, unknown>;

const typeName = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

export function asArgs(body: unknown, method: string): Args {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest(`${method}: args: must be object, got ${typeName(body)}`);
  }
  return body as Args;
}

export function str(args: Args, key: string, method: string, opts: { optional?: boolean; max?: number; min?: number } = {}): string {
  const v = args[key];
  if (v === undefined || v === null) {
    if (opts.optional) return '';
    throw badRequest(`${method}: args.${key}: must be string, got ${typeName(v)}`);
  }
  if (typeof v !== 'string') throw badRequest(`${method}: args.${key}: must be string, got ${typeName(v)}`);
  if (opts.min !== undefined && v.length < opts.min) throw badRequest(`${method}: args.${key}: must be non-empty string`);
  if (opts.max !== undefined && v.length > opts.max) throw badRequest(`${method}: args.${key}: too long`);
  return v;
}

export function optStr(args: Args, key: string, method: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw badRequest(`${method}: args.${key}: must be string, got ${typeName(v)}`);
  return v;
}

export function optNum(args: Args, key: string, method: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw badRequest(`${method}: args.${key}: must be number, got ${typeName(v)}`);
  return v;
}

export function optBool(args: Args, key: string, method: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw badRequest(`${method}: args.${key}: must be boolean, got ${typeName(v)}`);
  return v;
}

export function strArray(args: Args, key: string, method: string, opts: { optional?: boolean } = {}): string[] {
  const v = args[key];
  if (v === undefined || v === null) {
    if (opts.optional) return [];
    throw badRequest(`${method}: args.${key}: must be array, got ${typeName(v)}`);
  }
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw badRequest(`${method}: args.${key}: must be string[], got ${typeName(v)}`);
  }
  return v as string[];
}
