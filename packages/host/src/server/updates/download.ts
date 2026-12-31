import { createHash } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { badRequest, forbidden, HttpError } from '../../util/http.js';
import { createPinnedFetch } from '../../util/ssrf.js';
import { isBlockedIp, type DnsLookupFn } from '../link-preview.js';
import { extractManifestSummary, getManifestSha256, readManifestEntry } from './manifest.js';
import type { HostUpdatesConfig, PlatformManifestCacheEntry, UpdatePlatformKey } from './types.js';

const MANIFEST_FETCH_TIMEOUT_MS = 15_000;
const MAX_PROXY_BYTES = 512 * 1024 * 1024;
const MAX_UPDATE_BYTES = 128 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export interface VerifiedUpdateBundle {
  version: string;
  downloadUrl: string;
  archiveBuf: Buffer;
  actualSha: string;
}

function isPrivateHostnameLiteral(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (net.isIP(h) !== 0) {
    return isBlockedIp(h);
  }
  return false;
}

function defaultDnsLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function collectNormalizedHttpUrl(raw: unknown, out: Set<string>): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      out.add(parsed.toString());
    }
  } catch {
    // Ignore malformed URLs in untrusted manifests.
  }
}

function extractAllowedManifestUrls(entry: PlatformManifestCacheEntry): Set<string> {
  const urls = new Set<string>();
  collectNormalizedHttpUrl(entry.downloadUrl, urls);
  const manifest = entry.manifest;
  if (!manifest || typeof manifest !== 'object') return urls;

  const urlKeys = ['apkUrl', 'fullUrl', 'downloadUrl', 'url', 'latestUrl'] as const;
  const sections: Record<string, unknown>[] = [manifest];
  if (manifest.latest && typeof manifest.latest === 'object' && !Array.isArray(manifest.latest)) {
    sections.push(manifest.latest as Record<string, unknown>);
  }
  for (const section of sections) {
    for (const k of urlKeys) {
      collectNormalizedHttpUrl(section[k], urls);
    }
    if (Array.isArray(section.deltas)) {
      for (const delta of section.deltas) {
        if (!delta || typeof delta !== 'object') continue;
        const d = delta as Record<string, unknown>;
        collectNormalizedHttpUrl(d.url, urls);
        collectNormalizedHttpUrl(d.downloadUrl, urls);
        collectNormalizedHttpUrl(d.fullUrl, urls);
      }
    }
    if (section.platforms && typeof section.platforms === 'object' && !Array.isArray(section.platforms)) {
      for (const pVal of Object.values(section.platforms as Record<string, unknown>)) {
        if (!pVal || typeof pVal !== 'object') continue;
        const pObj = pVal as Record<string, unknown>;
        collectNormalizedHttpUrl(pObj.url, urls);
        collectNormalizedHttpUrl(pObj.downloadUrl, urls);
      }
    }
  }
  return urls;
}

function configuredOrigins(cfg: HostUpdatesConfig): Set<string> {
  const origins = new Set<string>();
  for (const url of [cfg.upstreamBaseUrl, ...Object.values(cfg.platformUrls)]) {
    if (!url) continue;
    try {
      origins.add(new URL(url).origin);
    } catch {
      // Invalid persisted URLs grant no access.
    }
  }
  return origins;
}

export class UpdateTransport {
  private readonly allowPrivateUpstream: boolean;
  private readonly fetchImpl: FetchLike;
  private readonly hasCustomFetch: boolean;
  private readonly hasCustomLookup: boolean;
  private readonly lookupFn: DnsLookupFn;

  constructor(
    private readonly getConfig: () => HostUpdatesConfig,
    opts: { fetchImpl?: FetchLike; lookupFn?: DnsLookupFn; allowPrivateUpstream?: boolean },
  ) {
    this.allowPrivateUpstream =
      opts.allowPrivateUpstream ?? process.env.ROKBOT_ALLOW_LOCAL_UPDATES === '1';
    this.hasCustomFetch = Boolean(opts.fetchImpl);
    this.hasCustomLookup = Boolean(opts.lookupFn);
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
    this.lookupFn = opts.lookupFn ?? defaultDnsLookup;
  }

  assertValidUrl(rawUrl: string, fieldName: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw badRequest(`${fieldName} must be a valid http/https URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequest(`${fieldName} must use http or https protocol`);
    }
    if (!this.allowPrivateUpstream && isPrivateHostnameLiteral(parsed.hostname)) {
      throw forbidden(`${fieldName} cannot point to a private or loopback host`);
    }
    return parsed;
  }

  private async ensureSafeTargetUrl(rawUrl: string): Promise<{ url: URL; addresses: LookupAddress[] }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw badRequest('invalid target url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequest('only http and https URLs are allowed');
    }
    if (this.allowPrivateUpstream) {
      return { url: parsed, addresses: [] };
    }

    if (isPrivateHostnameLiteral(parsed.hostname)) {
      throw forbidden('blocked private or loopback update URL');
    }
    if (net.isIP(parsed.hostname) !== 0) {
      const family = net.isIPv6(parsed.hostname) ? 6 : 4;
      return { url: parsed, addresses: [{ address: parsed.hostname, family }] };
    }
    if (this.hasCustomFetch && !this.hasCustomLookup) {
      return { url: parsed, addresses: [] };
    }
    const addrs = await this.lookupFn(parsed.hostname);
    if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) {
      throw forbidden('blocked update URL resolving to private IP');
    }
    const addresses: LookupAddress[] = addrs.map((a) => ({
      address: a.address,
      family: a.family === 4 || a.family === 6 ? a.family : net.isIPv6(a.address) ? 6 : 4,
    }));
    return { url: parsed, addresses };
  }

  async fetchManifest(platform: UpdatePlatformKey, upstreamUrl: string): Promise<PlatformManifestCacheEntry | null> {
    const { url: safeUrl, addresses } = await this.ensureSafeTargetUrl(upstreamUrl);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), MANIFEST_FETCH_TIMEOUT_MS);
    const transportFetch: FetchLike =
      !this.hasCustomFetch && addresses.length > 0
        ? (createPinnedFetch(addresses, { defaultMethod: 'GET' }) as FetchLike)
        : this.fetchImpl;
    let resp: Response;
    try {
      resp = await fetchWithTransientRetry(
        async (target, init) => {
          const r = await transportFetch(target, { ...init, redirect: 'error' });
          if (r.status >= 300 && r.status < 400) {
            await r.body?.cancel?.().catch(() => {});
            throw forbidden('unexpected redirect while fetching update manifest');
          }
          return r;
        },
        safeUrl.toString(),
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: ctrl.signal,
        },
        { delaysMs: [350, 1000], signal: ctrl.signal, retryOn5xx: true },
      );
    } finally {
      clearTimeout(timer);
    }
    return readManifestEntry(platform, upstreamUrl, resp);
  }

  private async openUpstreamStream(
    targetUrl: URL,
    method: 'GET' | 'HEAD',
    headers: Record<string, string>,
    redirectsLeft: number,
    addresses: LookupAddress[] = [],
  ): Promise<http.IncomingMessage> {
    const client = targetUrl.protocol === 'https:' ? https : http;
    return await new Promise<http.IncomingMessage>((resolve, reject) => {
      const outReq = client.request(
        targetUrl,
        {
          method,
          headers,
          timeout: 30_000,
          agent: false,
          ...(addresses.length > 0
            ? {
                lookup: (_host, options, cb) => {
                  if (options.all) cb(null, addresses);
                  else cb(null, addresses[0]!.address, addresses[0]!.family);
                },
              }
            : {}),
        },
        (upRes) => {
          const status = upRes.statusCode ?? 0;
          const loc = upRes.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc) {
            upRes.resume();
            if (redirectsLeft <= 0) {
              reject(new HttpError(502, 'too many upstream redirects'));
              return;
            }
            let nextUrl: URL;
            try {
              nextUrl = new URL(loc, targetUrl);
            } catch {
              reject(badRequest('invalid redirect location'));
              return;
            }
            this.ensureSafeTargetUrl(nextUrl.toString())
              .then((safeNext) =>
                this.openUpstreamStream(safeNext.url, method, headers, redirectsLeft - 1, safeNext.addresses),
              )
              .then(resolve, reject);
            return;
          }
          resolve(upRes);
        },
      );
      outReq.on('timeout', () => outReq.destroy(new Error('upstream proxy timeout')));
      outReq.on('error', reject);
      outReq.end();
    });
  }

  async proxyDownload(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
    cache: ReadonlyMap<UpdatePlatformKey, PlatformManifestCacheEntry>,
  ): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.allowProxyDownload) {
      throw forbidden('update download proxy is disabled by Host configuration');
    }
    if (!rawUrl.trim()) {
      throw badRequest('missing url parameter');
    }
    const { url: safeUrl, addresses } = await this.ensureSafeTargetUrl(rawUrl.trim());
    if (!this.allowPrivateUpstream) {
      const allowedOrigins = configuredOrigins(cfg);
      const normalizedRaw = safeUrl.toString();
      let inCachedManifest = false;
      for (const entry of cache.values()) {
        if (extractAllowedManifestUrls(entry).has(normalizedRaw)) {
          inCachedManifest = true;
          break;
        }
      }
      if (!allowedOrigins.has(safeUrl.origin) && !inCachedManifest) {
        throw forbidden('update download URL origin is not allowed');
      }
    }
    const method = (req.method ?? 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
    const upstreamHeaders: Record<string, string> = {};
    if (typeof req.headers.range === 'string' && req.headers.range.trim()) {
      upstreamHeaders.Range = req.headers.range.trim();
    }
    if (typeof req.headers['if-range'] === 'string' && req.headers['if-range'].trim()) {
      upstreamHeaders['If-Range'] = req.headers['if-range'].trim();
    }

    const upRes = await this.openUpstreamStream(safeUrl, method, upstreamHeaders, MAX_REDIRECTS, addresses);
    const status = upRes.statusCode ?? 502;
    const contentLength = Number(upRes.headers['content-length'] ?? '0');
    if (contentLength > MAX_PROXY_BYTES) {
      upRes.resume();
      throw new HttpError(413, 'proxied update file exceeds 512MB limit');
    }

    const outHeaders: Record<string, string> = {
      'Cache-Control': 'no-store',
    };
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
      const val = upRes.headers[h];
      if (typeof val === 'string' && val) outHeaders[h] = val;
    }
    res.writeHead(status, outHeaders);
    if (method === 'HEAD') {
      upRes.resume();
      res.end();
      return;
    }

    let transferred = 0;
    upRes.on('data', (chunk: Buffer) => {
      transferred += chunk.length;
      if (transferred > MAX_PROXY_BYTES) {
        upRes.destroy(new Error('proxied update file exceeded 512MB limit'));
      }
    });
    upRes.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on('close', () => {
      if (!upRes.destroyed) upRes.destroy();
    });
    upRes.pipe(res);
  }

  private async downloadUpstreamBuffer(rawUrl: string, maxBytes: number): Promise<Buffer> {
    const { url: safeUrl, addresses } = await this.ensureSafeTargetUrl(rawUrl);
    const upRes = await this.openUpstreamStream(safeUrl, 'GET', {}, MAX_REDIRECTS, addresses);
    const status = upRes.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      upRes.resume();
      throw new HttpError(502, `failed to download web update bundle (HTTP ${status})`);
    }
    const contentLength = Number(upRes.headers['content-length'] ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      upRes.resume();
      throw new HttpError(413, 'web update bundle exceeds 128MB limit');
    }
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      upRes.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          upRes.destroy(new HttpError(413, 'web update bundle exceeds 128MB limit'));
          return;
        }
        chunks.push(chunk);
      });
      upRes.on('end', () => resolve(Buffer.concat(chunks)));
      upRes.on('error', reject);
    });
  }

  async downloadVerifiedBundle(
    platform: 'host' | 'web',
    fetched: { disabled: boolean; manifest: Record<string, unknown> },
  ): Promise<VerifiedUpdateBundle> {
    if (fetched.disabled) {
      throw badRequest('Host updates service is disabled');
    }
    const manifest = fetched.manifest;
    const summary = extractManifestSummary(manifest);
    const version = summary.versionName?.trim();
    const downloadUrl = summary.downloadUrl?.trim();
    if (!version) {
      throw new HttpError(502, `${platform} update manifest is missing version`);
    }
    if (!downloadUrl) {
      throw new HttpError(502, `${platform} update manifest is missing download URL`);
    }

    const expectedShaRaw = getManifestSha256(manifest)?.trim().toLowerCase() ?? '';
    if (!/^[a-f0-9]{64}$/.test(expectedShaRaw)) {
      throw badRequest(`${platform} update manifest is missing valid sha256 checksum`);
    }

    const archiveBuf = await this.downloadUpstreamBuffer(downloadUrl, MAX_UPDATE_BYTES);
    const actualSha = createHash('sha256').update(archiveBuf).digest('hex');
    if (actualSha !== expectedShaRaw) {
      throw badRequest(`${platform} update sha256 checksum mismatch`);
    }
    return { version, downloadUrl, archiveBuf, actualSha };
  }
}
