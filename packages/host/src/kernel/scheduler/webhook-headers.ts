import { createHmac, timingSafeEqual } from 'node:crypto';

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
  if (!authHeader || !secret) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const token = match[1]!.trim();
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const MAX_WEBHOOK_HEADERS = 20;
const RESERVED_WEBHOOK_HEADERS = new Set([
  'x-rokbot-signature',
  'x-rokbot-signature-256',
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
