import { createHash } from 'node:crypto';
import dns from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { FetchLike } from '../../kernel/providers/types.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { badRequest, forbidden, HttpError } from '../../util/http.js';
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
  private readonly lookupFn: DnsLookupFn;

  constructor(
    private readonly getConfig: () => HostUpdatesConfig,
    opts: { fetchImpl?: FetchLike; lookupFn?: DnsLookupFn; allowPrivateUpstream?: boolean },
  ) {
    this.allowPrivateUpstream =
      opts.allowPrivateUpstream ?? process.env.ROKBOT_ALLOW_LOCAL_UPDATES === '1';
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

  private async ensureSafeTargetUrl(rawUrl: string, allowConfiguredOrigin = false): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw badRequest('invalid target url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequest('only http and https URLs are allowed');
    }
    if (this.allowPrivateUpstream) return parsed;

    const cfg = this.getConfig();
    if (isPrivateHostnameLiteral(parsed.hostname)) {
      throw forbidden('blocked private or loopback update URL');
    }
    if (allowConfiguredOrigin && configuredOrigins(cfg).has(parsed.origin)) return parsed;
    if (net.isIP(parsed.hostname) === 0) {
      const addrs = await this.lookupFn(parsed.hostname);
      if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) {
        throw forbidden('blocked update URL resolving to private IP');
      }
    }
    return parsed;
  }

  async fetchManifest(platform: UpdatePlatformKey, upstreamUrl: string): Promise<PlatformManifestCacheEntry | null> {
    await this.ensureSafeTargetUrl(upstreamUrl, true);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), MANIFEST_FETCH_TIMEOUT_MS);
    let resp: Response;
    try {
      resp = await fetchWithTransientRetry(
        this.fetchImpl,
        upstreamUrl,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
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
  ): Promise<http.IncomingMessage> {
    const client = targetUrl.protocol === 'https:' ? https : http;
    return await new Promise<http.IncomingMessage>((resolve, reject) => {
      const outReq = client.request(
        targetUrl,
        { method, headers, timeout: 30_000 },
        (upRes) => {
          const status = upRes.statusCode ?? 0;
          const loc = upRes.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc && redirectsLeft > 0) {
            upRes.resume();
            let nextUrl: URL;
            try {
              nextUrl = new URL(loc, targetUrl);
            } catch {
              reject(badRequest('invalid redirect location'));
              return;
            }
            this.ensureSafeTargetUrl(nextUrl.toString(), true)
              .then((safeNext) => this.openUpstreamStream(safeNext, method, headers, redirectsLeft - 1))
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
    const safeUrl = await this.ensureSafeTargetUrl(rawUrl.trim(), true);
    if (!this.allowPrivateUpstream) {
      const allowedOrigins = configuredOrigins(cfg);
      allowedOrigins.add('https://github.com');
      allowedOrigins.add('https://objects.githubusercontent.com');
      allowedOrigins.add('https://release-assets.githubusercontent.com');
      const normalizedRaw = safeUrl.toString();
      let inCachedManifest = false;
      for (const entry of cache.values()) {
        const serialized = JSON.stringify(entry.manifest);
        if (serialized.includes(normalizedRaw) || serialized.includes(rawUrl.trim())) {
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

    const upRes = await this.openUpstreamStream(safeUrl, method, upstreamHeaders, MAX_REDIRECTS);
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
    const safeUrl = await this.ensureSafeTargetUrl(rawUrl, true);
    const upRes = await this.openUpstreamStream(safeUrl, 'GET', {}, MAX_REDIRECTS);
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

    // Always record the digest, and compare it when the manifest supplies a valid SHA-256.
    const expectedShaRaw = getManifestSha256(manifest)?.trim().toLowerCase() ?? '';
    const hasExpectedSha = /^[a-f0-9]{64}$/.test(expectedShaRaw);

    const archiveBuf = await this.downloadUpstreamBuffer(downloadUrl, MAX_UPDATE_BYTES);
    const actualSha = createHash('sha256').update(archiveBuf).digest('hex');
    if (hasExpectedSha && actualSha !== expectedShaRaw) {
      throw badRequest(`${platform} update sha256 checksum mismatch`);
    }
    return { version, downloadUrl, archiveBuf, actualSha };
  }
}
