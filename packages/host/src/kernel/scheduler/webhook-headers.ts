import { createHmac, timingSafeEqual } from 'node:crypto';
import { validateHeaderName } from 'node:http';
import { badRequest } from '../../util/http.js';

export const WEBHOOK_BEARER_HEADER = 'authorization';
export const WEBHOOK_SIGNATURE_HEADER = 'x-rokbot-signature-256';
export const LEGACY_WEBHOOK_SIGNATURE_HEADER = 'x-rokbot-signature';

const RESERVED_INBOUND_WEBHOOK_HEADERS = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'cookie',
  'forwarded',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
]);

export interface InboundWebhookHeaders {
  inboundTokenHeader: string | null;
  inboundSignatureHeader: string | null;
}

export function readInboundWebhookHeaders(row?: Record<string, unknown>): InboundWebhookHeaders {
  return {
    inboundTokenHeader: typeof row?.inbound_token_header === 'string' ? row.inbound_token_header : null,
    inboundSignatureHeader: typeof row?.inbound_signature_header === 'string' ? row.inbound_signature_header : null,
  };
}

function parseInboundHeaderName(value: unknown, field: keyof InboundWebhookHeaders): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || /[\r\n]/.test(value)) {
    throw badRequest(`${field} must be an HTTP header name or null`);
  }
  const name = value.trim().toLowerCase();
  if (!name) return null;
  try {
    validateHeaderName(name);
  } catch {
    throw badRequest(`${field} must be an HTTP header name or null`);
  }
  if (RESERVED_INBOUND_WEBHOOK_HEADERS.has(name)) {
    throw badRequest(`${field} cannot use reserved HTTP header ${name}`);
  }
  return name;
}

export function resolveInboundWebhookHeaders(
  input: Record<string, unknown>,
  current = readInboundWebhookHeaders(),
): InboundWebhookHeaders {
  const inboundTokenHeader = input.inboundTokenHeader === undefined
    ? current.inboundTokenHeader
    : parseInboundHeaderName(input.inboundTokenHeader, 'inboundTokenHeader');
  const inboundSignatureHeader = input.inboundSignatureHeader === undefined
    ? current.inboundSignatureHeader
    : parseInboundHeaderName(input.inboundSignatureHeader, 'inboundSignatureHeader');
  if (inboundSignatureHeader && inboundTokenHeader === inboundSignatureHeader) {
    throw badRequest('inbound token and signature headers must be different');
  }
  return { inboundTokenHeader, inboundSignatureHeader };
}

export function signWebhookHmac(secret: string, body: string | Buffer): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verifyWebhookHmac(secret: string, body: string | Buffer, headerValue: string | undefined): boolean {
  if (!headerValue) return false;
  const cleaned = headerValue.startsWith('sha256=') ? headerValue.slice(7).trim() : headerValue.trim();
  const expected = signWebhookHmac(secret, body);
  const a = Buffer.from(cleaned, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyWebhookBearer(secret: string, authHeader: string | undefined): boolean {
  const token = authHeader?.trim().match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return verifyWebhookToken(secret, token);
}

export function verifyWebhookToken(secret: string, token: string | undefined): boolean {
  if (!token || !secret) return false;
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const MAX_WEBHOOK_HEADERS = 20;
const RESERVED_WEBHOOK_HEADERS = new Set([
  LEGACY_WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  'content-length',
  'host',
]);

/**
 * Validates and normalizes outbound webhook custom HTTP headers.
 * Rejects CR/LF injection, invalid header names, reserved HMAC headers, and >20 entries.
 */
export function sanitizeWebhookHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_WEBHOOK_HEADERS) {
    throw new Error(`Too many custom webhook headers (max ${MAX_WEBHOOK_HEADERS})`);
  }
  const out: Record<string, string> = {};
  for (const [kRaw, vRaw] of entries) {
    const key = String(kRaw ?? '').trim();
    if (!key) continue;
    if (/[\r\n]/.test(key) || !/^[A-Za-z0-9-]+$/.test(key)) {
      throw new Error(`Invalid webhook header name: ${key.slice(0, 40)}`);
    }
    const val = String(vRaw ?? '');
    if (/[\r\n]/.test(val)) {
      throw new Error(`Invalid CR/LF characters in header value for ${key}`);
    }
    if (RESERVED_WEBHOOK_HEADERS.has(key.toLowerCase())) {
      throw new Error(`Reserved webhook header cannot be overridden: ${key}`);
    }
    out[key] = val;
  }
  return out;
}
