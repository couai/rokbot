import type { FetchLike } from '../../kernel/providers/types.js';
import type { ParsedImageRef } from './types.js';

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

export async function fetchUpstreamImageDigest(
  imageRef: string,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
  opts: { registryBaseOverride?: string; authHeader?: string; timeoutMs?: number } = {},
): Promise<{ digest: string | null; contentType: string | null; status: number }> {
  const parsed = parseImageRef(imageRef);
  const baseUrl = (opts.registryBaseOverride || parsed.registry).replace(/\/+$/, '');
  const refTarget = parsed.digest || parsed.tag;
  const manifestUrl = `${baseUrl}/v2/${parsed.repository}/manifests/${encodeURIComponent(refTarget)}`;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  const requestManifest = async (method: 'HEAD' | 'GET', bearer?: string) => {
    const headers: Record<string, string> = { Accept: OCI_MANIFEST_ACCEPT };
    if (bearer) {
      headers.Authorization = `Bearer ${bearer}`;
    } else if (opts.authHeader) {
      headers.Authorization = opts.authHeader;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchImpl(manifestUrl, { method, headers, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  let resp = await requestManifest('HEAD');
  if (resp.status === 401) {
    const wwwAuth = resp.headers.get('www-authenticate') ?? '';
    const challenge = parseBearerChallenge(wwwAuth);
    if (!challenge) {
      return { digest: null, contentType: null, status: 401 };
    }
    const tokenUrl = new URL(challenge.realm);
    if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
    if (challenge.scope) tokenUrl.searchParams.set('scope', challenge.scope);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let tokenResp: Response;
    try {
      const tokHeaders: Record<string, string> = { Accept: 'application/json' };
      if (opts.authHeader) tokHeaders.Authorization = opts.authHeader;
      tokenResp = await fetchImpl(tokenUrl.toString(), { method: 'GET', headers: tokHeaders, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!tokenResp.ok) {
      return { digest: null, contentType: null, status: tokenResp.status };
    }
    const tokJson = (await tokenResp.json()) as { token?: string; access_token?: string };
    const token = tokJson.token || tokJson.access_token || '';
    if (!token) {
      return { digest: null, contentType: null, status: 401 };
    }
    resp = await requestManifest('HEAD', token);
    if (resp.ok && !resp.headers.get('docker-content-digest')) {
      resp = await requestManifest('GET', token);
    }
  } else if (resp.ok && !resp.headers.get('docker-content-digest')) {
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
