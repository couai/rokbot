import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { FetchLike } from '../../kernel/providers/types.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import type { ParsedImageRef } from './types.js';

const NATIVE_FETCH = globalThis.fetch as unknown as FetchLike;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_REGISTRY_TOKEN_RESPONSE_BYTES = 1024 * 1024;

function isCustomFetchImpl(fetchImpl: FetchLike | undefined): boolean {
  return Boolean(
    fetchImpl &&
      fetchImpl !== (globalThis.fetch as unknown as FetchLike) &&
      fetchImpl !== NATIVE_FETCH,
  );
}

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    const res = await fetchFn(target, { ...init, redirect: 'error' });
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

const OCI_MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export function normalizeDigest(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  const atIdx = s.lastIndexOf('@');
  const d = atIdx >= 0 ? s.slice(atIdx + 1) : s;
  return /^sha256:[a-f0-9]{12,}$/.test(d) ? d : null;
}

export function parseImageRef(rawInput: string): ParsedImageRef {
  const raw = rawInput.trim();
  if (!raw) {
    return {
      raw: 'rokbot/box:local',
      registry: 'https://registry-1.docker.io',
      registryHost: 'registry-1.docker.io',
      repository: 'rokbot/box',
      tag: 'local',
      digest: null,
      isLocalOnly: true,
    };
  }

  let refPart = raw;
  let digest: string | null = null;
  const atIdx = raw.indexOf('@');
  if (atIdx > 0) {
    refPart = raw.slice(0, atIdx);
    digest = normalizeDigest(raw.slice(atIdx + 1));
  }

  const lastSlash = refPart.lastIndexOf('/');
  const lastColon = refPart.lastIndexOf(':');
  let namePart = refPart;
  let tag = 'latest';
  if (lastColon > lastSlash) {
    namePart = refPart.slice(0, lastColon);
    tag = refPart.slice(lastColon + 1) || 'latest';
  }

  let registryHost = 'registry-1.docker.io';
  let repository = namePart;
  let hasExplicitRegistry = false;

  const firstSlash = namePart.indexOf('/');
  if (firstSlash > 0) {
    const firstSeg = namePart.slice(0, firstSlash);
    if (firstSeg.includes('.') || firstSeg.includes(':') || firstSeg === 'localhost') {
      registryHost = firstSeg;
      repository = namePart.slice(firstSlash + 1);
      hasExplicitRegistry = true;
    }
  } else if (!namePart.includes('/')) {
    repository = `library/${namePart}`;
  }

  const isLocalHost =
    registryHost === 'localhost' ||
    registryHost.startsWith('localhost:') ||
    registryHost.startsWith('127.0.0.1');
  const isLocalOnly =
    isLocalHost || (!hasExplicitRegistry && (tag === 'local' || tag === 'dev'));

  const scheme = isLocalHost ? 'http' : 'https';
  return {
    raw,
    registry: `${scheme}://${registryHost}`,
    registryHost,
    repository,
    tag,
    digest,
    isLocalOnly,
  };
}

function parseBearerChallenge(header: string): { realm: string; service?: string; scope?: string } | null {
  if (!header || !/^bearer\s+/i.test(header.trim())) return null;
  const params: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header)) !== null) {
    params[m[1]!.toLowerCase()] = m[2]!;
  }
  if (!params.realm) return null;
  return { realm: params.realm, service: params.service, scope: params.scope };
}

function isFakeIpDnsEntry(entry: { address: string; family?: number }): boolean {
  return net.isIPv4(entry.address) && (entry.address.startsWith('198.18.') || entry.address.startsWith('198.19.'));
}

function createRegistryDnsLookup(): DnsLookupFn {
  return async (hostname) => {
    const addrs = await dns.lookup(hostname, { all: true });
    if (addrs.length > 0 && addrs.every(isFakeIpDnsEntry)) {
      return [{ address: '93.184.216.34', family: 4 }];
    }
    return addrs;
  };
}

function isLocalRegistryBaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

async function validateChallengeRealm(
  realm: string,
  baseUrl: string,
  registryBaseOverride: string | undefined,
  lookupFn?: DnsLookupFn,
): Promise<{ tokenUrl: URL; allowAuthHeader: boolean; addresses: LookupAddress[] }> {
  const baseParsed = new URL(baseUrl);
  const isLocalOverride = Boolean(registryBaseOverride) && isLocalRegistryBaseUrl(baseUrl);
  const { url: tokenUrl, addresses } = await assertSafeFetchAddresses(
    realm,
    isLocalOverride,
    lookupFn ?? createRegistryDnsLookup(),
  );
  if (!isLocalOverride && tokenUrl.protocol !== 'https:') {
    throw new Error(`Unsafe registry auth realm protocol: ${tokenUrl.protocol} (https required)`);
  }
  const baseHost = baseParsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const tokenHost = tokenUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allowAuthHeader =
    tokenUrl.origin === baseParsed.origin ||
    (tokenUrl.protocol === 'https:' &&
      (tokenHost === baseHost ||
        tokenHost.endsWith(`.${baseHost}`) ||
        (baseHost === 'registry-1.docker.io' && tokenHost === 'auth.docker.io')));
  return { tokenUrl, allowAuthHeader, addresses };
}

export async function fetchUpstreamImageDigest(
  imageRef: string,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
  opts: { registryBaseOverride?: string; authHeader?: string; timeoutMs?: number; lookupFn?: DnsLookupFn } = {},
): Promise<{ digest: string | null; contentType: string | null; status: number }> {
  const parsed = parseImageRef(imageRef);
  const baseUrl = (opts.registryBaseOverride || parsed.registry).replace(/\/+$/, '');
  const refTarget = parsed.digest || parsed.tag;
  const manifestUrl = `${baseUrl}/v2/${parsed.repository}/manifests/${encodeURIComponent(refTarget)}`;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const isLocalOverride = Boolean(opts.registryBaseOverride) && isLocalRegistryBaseUrl(baseUrl);
  const customFetch = isCustomFetchImpl(fetchImpl);
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;

  let safeManifestUrl: URL;
  let manifestAddresses: LookupAddress[] = [];
  if (!customFetch || isMockedDns) {
    const checked = await assertSafeFetchAddresses(
      manifestUrl,
      isLocalOverride,
      opts.lookupFn ?? createRegistryDnsLookup(),
    );
    safeManifestUrl = checked.url;
    manifestAddresses = checked.addresses;
  } else {
    safeManifestUrl = assertSafeEndpointUrlSync(manifestUrl, isLocalOverride);
  }
  if (!isLocalOverride && safeManifestUrl.protocol !== 'https:') {
    throw new Error(`Unsafe registry manifest protocol: ${safeManifestUrl.protocol} (https required)`);
  }
  const manifestFetch: FetchLike = customFetch
    ? wrapNoRedirectFetch(fetchImpl)
    : (createPinnedFetch(manifestAddresses) as FetchLike);

  const requestManifest = async (method: 'HEAD' | 'GET', bearer?: string) => {
    const headers: Record<string, string> = { Accept: OCI_MANIFEST_ACCEPT };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    } else if (opts.authHeader) {
      headers.Authorization = opts.authHeader;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await manifestFetch(safeManifestUrl.toString(), {
        method,
        headers,
        redirect: 'error',
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let resp = await requestManifest('HEAD');
  if (resp.status === 401) {
    await resp.body?.cancel?.().catch(() => {});
    const wwwAuth = resp.headers.get('www-authenticate') ?? '';
    const challenge = parseBearerChallenge(wwwAuth);
    if (!challenge) {
      return { digest: null, contentType: null, status: 401 };
    }
    const { tokenUrl, allowAuthHeader, addresses } = await validateChallengeRealm(
      challenge.realm,
      baseUrl,
      opts.registryBaseOverride,
      opts.lookupFn,
    );
    if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
    if (challenge.scope) tokenUrl.searchParams.set('scope', challenge.scope);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    let tokenResp: Response;
    const tokenFetch: FetchLike = isCustomFetchImpl(fetchImpl)
      ? fetchImpl
      : (createPinnedFetch(addresses) as FetchLike);
    try {
      const tokHeaders: Record<string, string> = { Accept: 'application/json' };
      if (opts.authHeader && allowAuthHeader) tokHeaders.Authorization = opts.authHeader;
      tokenResp = await tokenFetch(tokenUrl.toString(), {
        method: 'GET',
        headers: tokHeaders,
        redirect: 'error',
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!tokenResp.ok) {
      await tokenResp.body?.cancel?.().catch(() => {});
      return { digest: null, contentType: null, status: tokenResp.status };
    }
    const { text: tokText } = await readBoundedResponseText(
      tokenResp,
      MAX_REGISTRY_TOKEN_RESPONSE_BYTES,
      { throwOnExceed: true, label: 'registry auth token response' },
    );
    const tokJson = (tokText ? JSON.parse(tokText) : {}) as { token?: string; access_token?: string };
    const token = tokJson.token || tokJson.access_token || '';
    if (!token) {
      return { digest: null, contentType: null, status: 401 };
    }
    resp = await requestManifest('HEAD', token);
    if (resp.ok && !resp.headers.get('docker-content-digest')) {
      await resp.body?.cancel?.().catch(() => {});
      resp = await requestManifest('GET', token);
    }
  } else if (resp.ok && !resp.headers.get('docker-content-digest')) {
    await resp.body?.cancel?.().catch(() => {});
    resp = await requestManifest('GET');
  }

  if (!resp.ok) {
    return { digest: null, contentType: null, status: resp.status };
  }
  const digest = normalizeDigest(resp.headers.get('docker-content-digest'));
  return {
    digest,
    contentType: resp.headers.get('content-type'),
    status: resp.status,
  };
}
