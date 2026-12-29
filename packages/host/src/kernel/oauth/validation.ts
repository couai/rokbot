import net from 'node:net';
import type { ApiFormat } from '@rokbot/protocol';
import { isBlockedIpv4, isBlockedIpv6 } from '../../server/link-preview.js';
import { badRequest } from '../../util/http.js';

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeApiFormat(raw: unknown): ApiFormat {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'openai-chat' || val === 'openai') return 'openai';
  if (val === 'openai-responses') return 'openai-responses';
  if (val === 'anthropic') return 'anthropic';
  throw badRequest(`invalid apiFormat: ${String(raw ?? '')}`);
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isBlockedRedirectIp(host: string): boolean {
  const clean = host.split('%')[0]?.toLowerCase() ?? host.toLowerCase();
  const ipKind = net.isIP(clean);
  if (ipKind === 4) {
    const parts = clean.split('.').map(Number);
    return parts[0] === 0 || (parts[0] === 169 && parts[1] === 254);
  }
  if (ipKind === 6) {
    if (clean === '::') return true;
    // Link-local fe80::/10 (first hextet 0xfe80..0xfebf)
    const first = clean.split(':')[0] ?? '';
    if (first && /^[0-9a-f]{1,4}$/i.test(first)) {
      const val = parseInt(first, 16);
      if (val >= 0xfe80 && val <= 0xfebf) return true;
    }
    // IPv4-mapped IPv6 ::ffff:169.254.x.x or ::ffff:0.x.x.x or hex form ::ffff:a9fe:...
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean);
    if (mappedV4?.[1]) {
      const parts = mappedV4[1].split('.').map(Number);
      return parts[0] === 0 || (parts[0] === 169 && parts[1] === 254);
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
    if (mappedHex?.[1]) {
      const hi = parseInt(mappedHex[1], 16);
      if ((hi & 0xff00) === 0 || hi === 0xa9fe) return true;
    }
  }
  return false;
}

export function validateOAuthRedirectUri(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw badRequest('redirectUri is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('invalid redirectUri');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('redirectUri must not contain embedded credentials');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('redirectUri must use http or https');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw badRequest('redirectUri missing hostname');
  }
  if (
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === '0.0.0.0' ||
    host === '::'
  ) {
    throw badRequest(`blocked private or metadata address in redirectUri: ${host}`);
  }
  if (isBlockedRedirectIp(host)) {
    throw badRequest(`blocked link-local or zero IP in redirectUri: ${host}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function validateOAuthUrl(rawUrl: string, fieldName = 'url'): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw badRequest(`${fieldName} is required`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest(`invalid ${fieldName}`);
  }
  if (parsed.username || parsed.password) {
    throw badRequest(`${fieldName} must not contain embedded credentials`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw badRequest(`${fieldName} missing hostname`);
  }

  const loopback = isLoopbackHostname(host);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      throw badRequest(`${fieldName} must use https (http is only allowed for localhost or 127.0.0.1)`);
    }
    return parsed.toString().replace(/\/+$/, '');
  }
  if (parsed.protocol !== 'https:') {
    throw badRequest(`${fieldName} must use https (or http for loopback)`);
  }

  if (!loopback) {
    if (
      host === 'metadata' ||
      host === 'metadata.google.internal' ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      host === '0.0.0.0' ||
      host === '::'
    ) {
      throw badRequest(`blocked private or metadata address in ${fieldName}: ${host}`);
    }
    const ipKind = net.isIP(host);
    if (ipKind === 4 && isBlockedIpv4(host)) {
      throw badRequest(`blocked private or link-local IPv4 in ${fieldName}: ${host}`);
    }
    if (ipKind === 6 && isBlockedIpv6(host)) {
      throw badRequest(`blocked private or link-local IPv6 in ${fieldName}: ${host}`);
    }
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function sanitizeOAuthErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw ?? '');
  return msg
    .replace(
      /(sk-[A-Za-z0-9_-]{8,}|gh[opu]_[A-Za-z0-9_]{8,}|(?:access_token|refresh_token|client_secret|id_token|code_verifier)=[^\s&"']+)/gi,
      (m) => {
        const eqIdx = m.indexOf('=');
        return eqIdx !== -1 ? `${m.slice(0, eqIdx + 1)}[REDACTED]` : '[REDACTED]';
      },
    )
    .replace(
      /"(access_token|refresh_token|client_secret|id_token|code_verifier|accessToken|refreshToken|clientSecret|idToken)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    )
    .replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]');
}
