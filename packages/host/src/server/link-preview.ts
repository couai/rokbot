import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { LinkPreview } from '@rokbot/protocol';
import { badRequest } from '../util/http.js';
import { sha256Hex } from '../util/ids.js';

const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 64;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TOTAL_TIMEOUT_MS = 12_000;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_FAVICON_BYTES = 128 * 1024;
const MAX_CONCURRENT_PER_USER = 4;

const ALLOWED_IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif|avif|x-icon|vnd\.microsoft\.icon)$/i;
const GATE_TITLES = new Set([
  '验证',
  '安全验证',
  '环境异常',
  '人机验证',
  '行为验证',
  '请完成验证',
  'just a moment...',
  'attention required!',
  'verify you are human',
]);

export interface LookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<LookupAddress[]>;

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/3 multicast + reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const clean = ip.toLowerCase().replace(/%.+$/, '');
  const hasMapped = clean.includes('.');
  let working = clean;
  if (hasMapped) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = working.slice(lastColon + 1);
    const v4Parts = v4.split('.').map(Number);
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16);
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

export function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // ::/96 (includes :: and ::1 and IPv4-compatible)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const v4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isBlockedIpv4(v4) || true; // ::ffff:0:0/96 is explicitly blocked by spec
  }
  // 64:ff9b::/96 (NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // 100::/64 (discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // fc00::/7 (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) return isBlockedIpv6(ip);
  return true;
}

/** Clash/Surge TUN uses 198.18.0.0/15 for DNS answers only. Never exempt literal URLs. */
export function isBlockedWebDnsAddress({ address, family }: LookupAddress): boolean {
  if (family !== net.isIP(address)) return true;
  if (family === 4 && (address.startsWith('198.18.') || address.startsWith('198.19.'))) return false;
  return isBlockedIp(address);
}

export function validatePreviewUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw badRequest('url must be a valid HTTP(S) URL (<= 2048 chars)');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('invalid url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('only http and https URLs are supported');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('credentials in URL are not allowed');
  }
  return parsed;
}

export function isForbiddenHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (net.isIP(bare) !== 0) {
    return isBlockedIp(bare);
  }
  return false;
}

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (code.startsWith('#')) {
      const cp = parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return named[code.toLowerCase()] ?? m;
  });
}

function sanitizeText(raw: string, maxLen: number): string {
  return decodeHtmlEntities(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractAttr(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
}

export function parseHtmlMetadata(html: string, finalUrl: URL): {
  title: string;
  description: string;
  siteName: string;
  canonicalUrl: string;
  imageUrl: string | null;
  faviconUrl: string | null;
  faviconCandidates: string[];
  isGated: boolean;
} {
  const metaMap = new Map<string, string>();
  const metaRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html)) !== null) {
    const tag = m[0];
    const key = (extractAttr(tag, 'property') ?? extractAttr(tag, 'name') ?? '').trim().toLowerCase();
    const content = extractAttr(tag, 'content');
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  let canonicalRaw: string | null = null;
  const rasterLinkIcons: string[] = [];
  const otherLinkIcons: string[] = [];

  const resolveRel = (raw: string | null): string | null => {
    if (!raw) return null;
    try {
      const u = new URL(decodeHtmlEntities(raw.trim()), finalUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u.toString();
    } catch {
      return null;
    }
  };

  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const tag = m[0];
    const rel = (extractAttr(tag, 'rel') ?? '').trim().toLowerCase();
    const href = extractAttr(tag, 'href');
    if (!href) continue;
    const relTokens = rel.split(/\s+/).filter(Boolean);
    if (relTokens.includes('canonical') && !canonicalRaw) {
      canonicalRaw = href;
    } else if (
      relTokens.includes('icon') ||
      relTokens.includes('apple-touch-icon') ||
      relTokens.includes('apple-touch-icon-precomposed')
    ) {
      const typeAttr = (extractAttr(tag, 'type') ?? '').trim().toLowerCase();
      const resolved = resolveRel(href);
      if (!resolved) continue;
      let pathname = '';
      try {
        pathname = new URL(resolved).pathname.toLowerCase();
      } catch {
        // ignore
      }
      if (typeAttr.includes('svg') || pathname.endsWith('.svg')) continue;
      const isRaster =
        relTokens.includes('apple-touch-icon') ||
        relTokens.includes('apple-touch-icon-precomposed') ||
        /^image\/(png|webp|jpeg|jpg|gif)\b/.test(typeAttr) ||
        /\.(png|webp|jpe?g|gif)$/.test(pathname);
      if (isRaster) {
        rasterLinkIcons.push(resolved);
      } else {
        otherLinkIcons.push(resolved);
      }
    }
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitle = metaMap.get('og:title') ?? metaMap.get('twitter:title') ?? titleMatch?.[1] ?? finalUrl.hostname;
  const rawDesc = metaMap.get('og:description') ?? metaMap.get('twitter:description') ?? metaMap.get('description') ?? '';
  const rawSite = metaMap.get('og:site_name') ?? finalUrl.hostname;
  const rawImg = metaMap.get('og:image') ?? metaMap.get('twitter:image') ?? null;

  const title = sanitizeText(rawTitle, 512);
  const description = sanitizeText(rawDesc, 2048);
  const siteName = sanitizeText(rawSite, 256);

  const canonicalUrl = resolveRel(canonicalRaw) ?? finalUrl.toString();
  const imageUrl = resolveRel(rawImg);

  const seenIcons = new Set<string>();
  const faviconCandidates: string[] = [];
  for (const cand of [
    ...rasterLinkIcons,
    ...otherLinkIcons,
    `${finalUrl.origin}/favicon.ico`,
    `${finalUrl.origin}/apple-touch-icon.png`,
  ]) {
    if (!cand || seenIcons.has(cand)) continue;
    seenIcons.add(cand);
    faviconCandidates.push(cand);
  }
  const faviconUrl = faviconCandidates[0] ?? null;

  const normalizedPath = finalUrl.pathname.toLowerCase();
  const isGated =
    normalizedPath.includes('captcha') ||
    normalizedPath.includes('wappoc_appmsg') ||
    GATE_TITLES.has(title.trim().toLowerCase());

  return {
    title,
    description,
    siteName,
    canonicalUrl,
    imageUrl,
    faviconUrl,
    faviconCandidates,
    isGated,
  };
}

export class LinkPreviewService {
  private readonly inflight = new Map<string, Promise<LinkPreview | null>>();
  private readonly userConcurrency = new Map<string, number>();
  private readonly lookupFn: DnsLookupFn;
  private evictPromise: Promise<void> | null = null;
  private evictPending = false;

  constructor(
    private readonly cacheDir: string,
    opts: { lookupFn?: DnsLookupFn } = {},
  ) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.lookupFn =
      opts.lookupFn ??
      (async (hostname: string) => {
        const res = await dns.promises.lookup(hostname, { all: true, verbatim: true });
        return res.map((r) => ({ address: r.address, family: r.family }));
      });
  }

  private cachePathFor(normalizedUrl: string): string {
    return path.join(this.cacheDir, `${sha256Hex(normalizedUrl)}.json`);
  }

  private async readCache(normalizedUrl: string): Promise<LinkPreview | null> {
    const fp = this.cachePathFor(normalizedUrl);
    try {
      const raw = await fs.promises.readFile(fp, 'utf8');
      const parsed = JSON.parse(raw) as { expiresAt: number; preview: LinkPreview };
      if (!parsed || typeof parsed.expiresAt !== 'number' || Date.now() >= parsed.expiresAt) {
        await fs.promises.unlink(fp).catch(() => {});
        return null;
      }
      // Touch mtime for LRU
      try {
        const nowSec = Date.now() / 1000;
        await fs.promises.utimes(fp, nowSec, nowSec);
      } catch {
        // ignore mtime touch failures
      }
      return parsed.preview;
    } catch {
      return null;
    }
  }

  private async writeCache(normalizedUrl: string, preview: LinkPreview): Promise<void> {
    await fs.promises.mkdir(this.cacheDir, { recursive: true });
    const fp = this.cachePathFor(normalizedUrl);
    await fs.promises.writeFile(fp, JSON.stringify({ expiresAt: Date.now() + CACHE_TTL_MS, preview }), 'utf8');
    await this.evictCacheIfNeeded();
  }

  private async evictCacheIfNeeded(): Promise<void> {
    if (this.evictPromise) {
      this.evictPending = true;
      await this.evictPromise;
      return;
    }
    this.evictPromise = (async () => {
      try {
        do {
          this.evictPending = false;
          let names: string[];
          try {
            names = (await fs.promises.readdir(this.cacheDir)).filter((f) => f.endsWith('.json'));
          } catch {
            return;
          }
          const stats = await Promise.all(
            names.map(async (f) => {
              const full = path.join(this.cacheDir, f);
              try {
                const st = await fs.promises.stat(full);
                return { path: full, size: st.size, mtimeMs: st.mtimeMs };
              } catch {
                return null;
              }
            }),
          );
          const entries = stats.filter((e): e is { path: string; size: number; mtimeMs: number } => e !== null);
          let totalBytes = entries.reduce((s, e) => s + e.size, 0);
          if (entries.length <= CACHE_MAX_ENTRIES && totalBytes <= CACHE_MAX_BYTES) continue;
          entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
          let remaining = entries.length;
          for (const e of entries) {
            if (remaining <= CACHE_MAX_ENTRIES && totalBytes <= CACHE_MAX_BYTES) break;
            try {
              await fs.promises.unlink(e.path);
              totalBytes -= e.size;
              remaining -= 1;
            } catch {
              // ignore ENOENT / concurrent deletion
            }
          }
        } while (this.evictPending);
      } finally {
        this.evictPromise = null;
      }
    })();
    await this.evictPromise;
  }

  private async resolveSafeAddress(urlObj: URL): Promise<LookupAddress | null> {
    const rawHost = urlObj.hostname;
    if (isForbiddenHostname(rawHost)) return null;
    const bare = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    const ipKind = net.isIP(bare);
    if (ipKind !== 0) {
      if (isBlockedIp(bare)) return null;
      return { address: bare, family: ipKind };
    }
    let addrs: LookupAddress[];
    try {
      addrs = await this.lookupFn(bare);
    } catch {
      return null;
    }
    if (!addrs || addrs.length === 0) return null;
    if (addrs.some(isBlockedWebDnsAddress)) return null;
    return addrs[0]!;
  }

  private async fetchSafeResource(
    initialUrl: URL,
    opts: { maxBytes: number; accept: string; deadlineMs: number; referer?: string },
  ): Promise<{ finalUrl: URL; statusCode: number; contentType: string; contentEncoding: string; body: Buffer } | null> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const remainingMs = opts.deadlineMs - Date.now();
      if (remainingMs <= 100) return null;

      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') return null;
      if (currentUrl.username || currentUrl.password) return null;

      const pinned = await this.resolveSafeAddress(currentUrl);
      if (!pinned) return null;

      const result = await this.singlePinnedRequest(currentUrl, pinned, {
        maxBytes: opts.maxBytes,
        accept: opts.accept,
        timeoutMs: remainingMs,
        referer: opts.referer,
      });
      if (!result) return null;

      if (
        (result.statusCode === 301 ||
          result.statusCode === 302 ||
          result.statusCode === 303 ||
          result.statusCode === 307 ||
          result.statusCode === 308) &&
        result.location
      ) {
        try {
          currentUrl = new URL(result.location, currentUrl);
          continue;
        } catch {
          return null;
        }
      }
      return {
        finalUrl: currentUrl,
        statusCode: result.statusCode,
        contentType: result.contentType,
        contentEncoding: result.contentEncoding,
        body: result.body,
      };
    }
    return null;
  }

  private singlePinnedRequest(
    targetUrl: URL,
    pinned: LookupAddress,
    opts: { maxBytes: number; accept: string; timeoutMs: number; referer?: string },
  ): Promise<{ statusCode: number; contentType: string; contentEncoding: string; location?: string; body: Buffer } | null> {
    return new Promise((resolve) => {
      const isHttps = targetUrl.protocol === 'https:';
      const mod = isHttps ? https : http;
      const headers: Record<string, string> = {
        Host: targetUrl.host,
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 RokBot-LinkPreview/1.0',
        Accept: opts.accept,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate',
      };
      if (opts.referer) {
        headers.Referer = opts.referer;
      }
      const req = mod.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          agent: false,
          headers,
          timeout: opts.timeoutMs,
          lookup: (_hostname, options, cb) => {
            if (options && typeof options === 'object' && options.all) {
              (cb as unknown as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(null, [pinned]);
            } else {
              cb(null, pinned.address, pinned.family);
            }
          },
          ...(isHttps ? { servername: targetUrl.hostname } : {}),
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
          const contentEncoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
          const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;

          if (statusCode >= 300 && statusCode < 400 && location) {
            res.resume();
            resolve({ statusCode, contentType, contentEncoding, location, body: Buffer.alloc(0) });
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          let exceeded = false;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > opts.maxBytes) {
              exceeded = true;
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (exceeded) {
              resolve(null);
            } else {
              resolve({ statusCode, contentType, contentEncoding, location, body: Buffer.concat(chunks) });
            }
          });
          res.on('error', () => resolve(null));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => resolve(null));
      req.end();
    });
  }

  private async fetchImageDataUrl(
    rawUrl: string | null,
    maxBytes: number,
    deadlineMs: number,
    referer?: string,
  ): Promise<string | null> {
    if (!rawUrl) return null;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    const res = await this.fetchSafeResource(parsed, {
      maxBytes,
      accept: 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/x-icon,*/*;q=0.5',
      deadlineMs,
      referer,
    });
    if (!res || res.statusCode < 200 || res.statusCode >= 300 || res.body.length === 0) return null;
    const body = await this.decompressBody(res.body, res.contentEncoding, maxBytes);
    if (!body || body.length === 0) return null;
    const mime = res.contentType.split(';')[0]!.trim().toLowerCase();
    if (mime === 'image/svg+xml' || !ALLOWED_IMAGE_MIME_RE.test(mime)) return null;
    const head = body
      .subarray(0, 64)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .trimStart()
      .toLowerCase();
    if (
      head.startsWith('<!doctype') ||
      head.startsWith('<html') ||
      head.startsWith('<svg') ||
      head.startsWith('<?xml')
    ) {
      return null;
    }
    const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
    return `data:${normalizedMime};base64,${body.toString('base64')}`;
  }

  private async decompressBody(raw: Buffer, contentEncoding: string, maxBytes: number): Promise<Buffer | null> {
    try {
      let out = raw;
      if (contentEncoding.includes('gzip')) {
        out = await gunzipAsync(raw, { maxOutputLength: maxBytes * 2 });
      } else if (contentEncoding.includes('deflate')) {
        out = await inflateAsync(raw, { maxOutputLength: maxBytes * 2 });
      } else if (contentEncoding.includes('br')) {
        out = await brotliDecompressAsync(raw, { maxOutputLength: maxBytes * 2 });
      }
      return out.length > maxBytes * 2 ? null : out;
    } catch {
      return null;
    }
  }

  private decodeHtmlBody(buf: Buffer, contentType: string): string {
    const headerCharset = /charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i.exec(contentType)?.[1]?.toLowerCase();
    const sniff = buf.subarray(0, 2048).toString('latin1');
    const metaCharset = /<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i.exec(sniff)?.[1]?.toLowerCase();
    const charset = headerCharset || metaCharset || 'utf-8';
    if (charset === 'gbk' || charset === 'gb2312' || charset === 'gb18030') {
      try {
        return new TextDecoder('gb18030').decode(buf);
      } catch {
        // fall through to utf-8
      }
    }
    try {
      return new TextDecoder(charset).decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }

  async unfurl(params: {
    url: string;
    userId: string;
    cacheOnly?: boolean;
  }): Promise<{ ok: true; cached: boolean; preview: LinkPreview | null }> {
    const parsed = validatePreviewUrl(params.url);
    const normalizedUrl = parsed.toString();

    const cached = await this.readCache(normalizedUrl);
    if (cached) {
      return { ok: true, cached: true, preview: cached };
    }
    if (params.cacheOnly) {
      return { ok: true, cached: false, preview: null };
    }

    const existingInflight = this.inflight.get(normalizedUrl);
    if (existingInflight) {
      const preview = await existingInflight;
      return { ok: true, cached: false, preview };
    }

    const activeCount = this.userConcurrency.get(params.userId) ?? 0;
    if (activeCount >= MAX_CONCURRENT_PER_USER) {
      return { ok: true, cached: false, preview: null };
    }

    this.userConcurrency.set(params.userId, activeCount + 1);
    const promise = (async (): Promise<LinkPreview | null> => {
      try {
        const deadlineMs = Date.now() + TOTAL_TIMEOUT_MS;
        const htmlRes = await this.fetchSafeResource(parsed, {
          maxBytes: MAX_HTML_BYTES,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
          deadlineMs,
        });
        if (!htmlRes || htmlRes.statusCode < 200 || htmlRes.statusCode >= 300) return null;
        const mime = htmlRes.contentType.split(';')[0]!.trim().toLowerCase();
        if (!mime.includes('text/html') && !mime.includes('application/xhtml+xml')) {
          return null;
        }
        const decompressed = await this.decompressBody(htmlRes.body, htmlRes.contentEncoding, MAX_HTML_BYTES);
        if (!decompressed) return null;
        const html = this.decodeHtmlBody(decompressed, htmlRes.contentType);
        const meta = parseHtmlMetadata(html, htmlRes.finalUrl);
        if (meta.isGated) return null;

        const referer = htmlRes.finalUrl.toString();
        const fetchFirstFavicon = async (): Promise<string | null> => {
          for (const candidate of meta.faviconCandidates.slice(0, 4)) {
            const dataUrl = await this.fetchImageDataUrl(candidate, MAX_FAVICON_BYTES, deadlineMs, referer);
            if (dataUrl) return dataUrl;
          }
          return null;
        };
        const [imageDataUrl, faviconDataUrl] = await Promise.all([
          this.fetchImageDataUrl(meta.imageUrl, MAX_IMAGE_BYTES, deadlineMs, referer),
          fetchFirstFavicon(),
        ]);

        const preview: LinkPreview = {
          url: normalizedUrl,
          canonicalUrl: meta.canonicalUrl,
          title: meta.title || htmlRes.finalUrl.hostname,
          description: meta.description,
          siteName: meta.siteName || htmlRes.finalUrl.hostname,
          hostname: htmlRes.finalUrl.hostname,
          imageDataUrl,
          faviconDataUrl,
          fetchedAt: Date.now(),
        };
        await this.writeCache(normalizedUrl, preview);
        return preview;
      } catch {
        return null;
      } finally {
        this.inflight.delete(normalizedUrl);
        const cur = (this.userConcurrency.get(params.userId) ?? 1) - 1;
        if (cur <= 0) this.userConcurrency.delete(params.userId);
        else this.userConcurrency.set(params.userId, cur);
      }
    })();

    this.inflight.set(normalizedUrl, promise);
    const preview = await promise;
    return { ok: true, cached: false, preview };
  }
}
