import { getMediaProviderDescriptor, getWebSearchProviderDescriptor, MEDIA_PROVIDER_REGISTRY } from './descriptors.js';
import type { MediaSectionKey } from './types.js';

export function getOriginOrCleanBase(cleanBase: string): string {
  try {
    return new URL(cleanBase).origin;
  } catch {
    return cleanBase.replace(/\/v1$/i, '');
  }
}

export function detectMediaProviderKind(
  baseUrl: string,
  oauthProviderId?: string,
  providerId?: string,
): string {
  const base = (baseUrl || '').toLowerCase();
  const oid = (oauthProviderId || '').toLowerCase();
  const pid = (providerId || '').toLowerCase();

  if (oid) {
    for (const desc of MEDIA_PROVIDER_REGISTRY) {
      if (desc.matchOAuthIds?.some((x) => oid === x.toLowerCase())) {
        return desc.id;
      }
    }
  }
  for (const desc of MEDIA_PROVIDER_REGISTRY) {
    if (desc.matchHosts?.some((h) => base.includes(h.toLowerCase()))) {
      return desc.id;
    }
    if (pid && desc.matchIds?.some((m) => pid.includes(m.toLowerCase()))) {
      return desc.id;
    }
  }
  return 'openai';
}

/**
 * Resolve the effective provider ID with explicit-first semantics:
 * an explicitly configured provider (including 'custom') takes precedence over URL sniffing.
 * URL/ID matching is only used as a fallback when no explicit provider is specified.
 */
export function resolveMediaProviderId(
  explicitProvider?: string,
  baseOrEndpoint?: string,
  oauthProviderId?: string,
  providerId?: string,
  model?: string,
): string {
  const explicit = (explicitProvider || '').trim().toLowerCase();
  if (explicit) {
    const desc = getMediaProviderDescriptor(explicit);
    if (desc) return desc.id;
    return explicit;
  }
  if ((model || '').trim().toLowerCase() === 'codex-transcribe') {
    return 'openai-codex';
  }
  return detectMediaProviderKind(baseOrEndpoint || '', oauthProviderId, providerId);
}

export function deriveMediaEndpointForProvider(
  kind: MediaSectionKey,
  providerKind: string,
  cleanBase: string,
): { baseUrl: string; endpoint: string; url?: string } {
  if (kind === 'webSearch') {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  const desc = getMediaProviderDescriptor(providerKind) ?? getMediaProviderDescriptor('openai')!;
  const tpl =
    desc.endpointTemplates?.[kind] ??
    getMediaProviderDescriptor('openai')?.endpointTemplates?.[kind];
  if (!tpl) {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  if (tpl.alreadyTerminalPattern && new RegExp(tpl.alreadyTerminalPattern, 'i').test(cleanBase)) {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  if (tpl.mode === 'fixed' && tpl.fixedUrl) {
    return { baseUrl: cleanBase, endpoint: tpl.fixedUrl };
  }
  if (tpl.mode === 'origin-path') {
    const origin = getOriginOrCleanBase(cleanBase);
    return { baseUrl: cleanBase, endpoint: `${origin}${tpl.path || ''}` };
  }
  if (tpl.mode === 'websocket') {
    const wsBase = cleanBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const suffix = tpl.path || '/realtime';
    const wsUrl = wsBase.endsWith(suffix) ? wsBase : `${wsBase}${suffix}`;
    return { baseUrl: wsUrl, endpoint: wsUrl, url: wsUrl };
  }
  if (tpl.mode === 'base-as-is') {
    return { baseUrl: cleanBase, endpoint: cleanBase };
  }
  return { baseUrl: cleanBase, endpoint: `${cleanBase}${tpl.path || ''}` };
}

export function normalizeWebSearchBaseUrl(adapter: string, rawBase: string): string {
  const desc = getWebSearchProviderDescriptor(adapter);
  const trimmed = (rawBase || desc?.defaultBaseUrl || '').trim();
  if (!trimmed) return '';
  if (desc?.stripSuffixPattern) {
    return trimmed.replace(new RegExp(desc.stripSuffixPattern, 'i'), '').replace(/\/+$/, '');
  }
  return trimmed.replace(/\/+$/, '');
}
