import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

export interface DesktopLinkPreviewResult {
  url: string;
  canonicalUrl?: string;
  title?: string;
  description?: string;
  siteName?: string;
  hostname: string;
  imageDataUrl?: string;
  faviconDataUrl?: string;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export interface SafePublicUrlResult {
  url: URL;
  addresses: LookupAddress[];
}

const PREVIEW_TTL_MS = 15 * 60_000;
const MAX_CACHE_ENTRIES = 200;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_FAVICON_BYTES = 192 * 1024;
const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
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
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 RokBotPreview/1.0';

const previewCache = new Map<string, { expiresAt: number; value: { ok: boolean; preview: DesktopLinkPreviewResult | null } }>();

export function clearLinkPreviewCache(): void {
  previewCache.clear();
}

function parseIpv6Groups(ip: string): number[] | null {
  let addr = ip.trim().toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  if (!addr) return null;

  let ipv4Tail: [number, number] | null = null;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Part = addr.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    ipv4Tail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(':')) addr += '0';
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]!);
  if (!left) return null;
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!right) return null;

  const targetLen = ipv4Tail ? 6 : 8;
  let groups: number[];
  if (halves.length === 2) {
    const missing = targetLen - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== targetLen) return null;
    groups = left;
  }

  return ipv4Tail ? [...groups, ipv4Tail[0], ipv4Tail[1]] : groups;
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(rawIp: string): boolean {
  const cleaned = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  const groups = parseIpv6Groups(cleaned);
  if (!groups || groups.length !== 8) return true;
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
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4(groupsToIpv4(g6, g7));
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    return isPrivateIpv4(groupsToIpv4(g6, g7));
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 1) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIpv4(groupsToIpv4(g6, g7));
    }
  }
  if (g0 === 0x2002) {
    return isPrivateIpv4(groupsToIpv4(g1, g2));
  }
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true;
  return false;
}

function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const kind = net.isIP(clean);
  if (kind === 4) return isPrivateIpv4(clean);
  if (kind === 6) return isPrivateIpv6(clean);
  return true;
}

function isFakeIpDnsEntry(entry: { address: string; family?: number }): boolean {
  const cleaned = entry.address.trim();
  if (!net.isIPv4(cleaned)) return false;
  const parts = cleaned.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function toLookupAddress(entry: { address: string; family?: number }): LookupAddress {
  const family = entry.family === 4 || entry.family === 6 ? entry.family : net.isIPv6(entry.address) ? 6 : 4;
  return { address: entry.address, family };
}

function normalizeUrlHostname(parsed: URL): string {
  return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn?: DnsLookupFn,
): Promise<SafePublicUrlResult | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = normalizeUrlHostname(parsed);
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal')
  ) {
    return null;
  }
  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) return null;
    return {
      url: parsed,
      addresses: [{ address: host, family: net.isIPv6(host) ? 6 : 4 }],
    };
  }
  try {
    const records = lookupFn
      ? await lookupFn(host)
      : await dns.lookup(host, { all: true, verbatim: true });
    if (!records.length) return null;
    const allFakeIpDns = records.every(isFakeIpDnsEntry);
    const addresses: LookupAddress[] = [];
    for (const rec of records) {
      if (!allFakeIpDns && isBlockedIpAddress(rec.address)) return null;
      addresses.push(toLookupAddress(rec));
    }
    return { url: parsed, addresses };
  } catch {
    return null;
  }
}

export function createPinnedFetch(
  addresses: LookupAddress[],
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    }
    const parsed = input instanceof URL ? input : new URL(input);
    const transport = parsed.protocol === 'https:' ? https : http;
    const requestHeaders: http.OutgoingHttpHeaders = {};
    new Headers(init.headers).forEach((value, key) => {
      requestHeaders[key] = value;
    });

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = transport.request(
        parsed,
        {
          method: init.method ?? 'GET',
          agent: false,
          signal: init.signal ?? undefined,
          headers: requestHeaders,
          ...(addresses.length > 0
            ? {
                lookup: (_host, options, cb) => {
                  if (options.all) {
                    cb(null, addresses);
                    return;
                  }
                  const preferred =
                    options.family === 4 || options.family === 6
                      ? addresses.find((addr) => addr.family === options.family) ?? addresses[0]!
                      : addresses[0]!;
                  cb(null, preferred.address, preferred.family);
                },
              }
            : {}),
        },
        resolve,
      );
      req.on('error', reject);
      req.end();
    });

    const status = res.statusCode ?? 502;
    const headers = new Headers();
    for (const [key, val] of Object.entries(res.headers)) {
      if (Array.isArray(val)) {
        for (const item of val) headers.append(key, item);
      } else if (typeof val === 'string') {
        headers.set(key, val);
      }
    }

    if ((status >= 300 && status < 400) || status === 204 || status === 205 || status === 304) {
      res.destroy();
      return new Response(null, { status, headers });
    }

    const body = Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>;
    return new Response(body, { status, headers });
  };
}

async function readBodyCapped(resp: Response, maxBytes: number): Promise<Buffer | null> {
  const cl = Number(resp.headers.get('content-length') || 0);
  if (cl > maxBytes) {
    await resp.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = resp.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
    }
  } catch {
    return chunks.length ? Buffer.concat(chunks) : null;
  }
  return Buffer.concat(chunks);
}

export async function fetchSafeWithRedirects(
  initialTarget: string | SafePublicUrlResult,
  timeoutMs: number,
  maxBytes: number,
  accept: string,
  opts?: {
    lookupFn?: DnsLookupFn;
    pinnedFetchFactory?: (addresses: LookupAddress[]) => (input: string | URL, init?: RequestInit) => Promise<Response>;
  },
): Promise<{ finalUrl: string; contentType: string; buffer: Buffer } | null> {
  let current: string | SafePublicUrlResult = initialTarget;
  const makeFetch = opts?.pinnedFetchFactory ?? createPinnedFetch;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safeTarget =
      typeof current === 'string'
        ? await assertSafePublicUrl(current, opts?.lookupFn)
        : current;
    if (!safeTarget) return null;
    const pinnedFetch = makeFetch(safeTarget.addresses);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await pinnedFetch(safeTarget.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: {
          'user-agent': USER_AGENT,
          accept,
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        await resp.body?.cancel().catch(() => undefined);
        if (!loc || hop === MAX_REDIRECTS) return null;
        current = new URL(loc, safeTarget.url).toString();
        continue;
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }
      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      const buffer = await readBodyCapped(resp, maxBytes);
      if (!buffer) return null;
      return { finalUrl: safeTarget.url.toString(), contentType, buffer };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function safeFromCodePoint(cp: number): string {
  if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD';
  }
  return String.fromCodePoint(cp);
}

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1]!.toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function resolveMaybeUrl(candidate: string | undefined, baseUrl: string): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) return undefined;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

async function fetchImageAsDataUrl(
  url: string,
  maxBytes: number,
  fetchOpts?: {
    lookupFn?: DnsLookupFn;
    pinnedFetchFactory?: (addresses: LookupAddress[]) => (input: string | URL, init?: RequestInit) => Promise<Response>;
  },
): Promise<string | undefined> {
  const fetched = await fetchSafeWithRedirects(url, 3000, maxBytes, 'image/*,*/*;q=0.5', fetchOpts);
  if (!fetched || fetched.buffer.length === 0) return undefined;
  const rawMime = fetched.contentType.split(';')[0]?.trim() || '';
  let mime = rawMime;
  if (!mime.startsWith('image/')) {
    if (rawMime && rawMime !== 'application/octet-stream' && rawMime !== 'binary/octet-stream') {
      return undefined;
    }
    // Infer common icon/image formats only when server omits content-type or sends octet-stream
    if (/\.ico(\?|$)/i.test(fetched.finalUrl)) mime = 'image/x-icon';
    else if (/\.png(\?|$)/i.test(fetched.finalUrl)) mime = 'image/png';
    else if (/\.jpe?g(\?|$)/i.test(fetched.finalUrl)) mime = 'image/jpeg';
    else if (/\.webp(\?|$)/i.test(fetched.finalUrl)) mime = 'image/webp';
    else if (/\.svg(\?|$)/i.test(fetched.finalUrl)) mime = 'image/svg+xml';
    else return undefined;
  }
  if (mime === 'image/svg+xml') {
    const text = fetched.buffer.toString('utf8');
    if (/<script\b|\bon[a-z]+\s*=|<foreignObject\b|<iframe\b|javascript:/i.test(text)) return undefined;
  } else {
    const head = fetched.buffer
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
      return undefined;
    }
  }
  return `data:${mime};base64,${fetched.buffer.toString('base64')}`;
}

function putCache(url: string, value: { ok: boolean; preview: DesktopLinkPreviewResult | null }): void {
  if (previewCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = previewCache.keys().next().value;
    if (oldest) previewCache.delete(oldest);
  }
  previewCache.set(url, { expiresAt: Date.now() + PREVIEW_TTL_MS, value });
}

export async function fetchDesktopLinkPreview(
  rawUrl: string,
  opts?: {
    lookupFn?: DnsLookupFn;
    pinnedFetchFactory?: (addresses: LookupAddress[]) => (input: string | URL, init?: RequestInit) => Promise<Response>;
  },
): Promise<{ ok: boolean; preview: DesktopLinkPreviewResult | null }> {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return { ok: false, preview: null };

  const cached = previewCache.get(trimmed);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const safeTarget = await assertSafePublicUrl(trimmed, opts?.lookupFn);
  if (!safeTarget) {
    return { ok: false, preview: null };
  }

  const hostname = safeTarget.url.hostname.replace(/^www\./i, '');
  const htmlFetch = await fetchSafeWithRedirects(
    safeTarget,
    4500,
    MAX_HTML_BYTES,
    'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    opts,
  );

  if (!htmlFetch) {
    const value = { ok: false, preview: null };
    putCache(trimmed, value);
    return value;
  }

  const isHtml =
    htmlFetch.contentType.includes('text/html') ||
    htmlFetch.contentType.includes('application/xhtml') ||
    !htmlFetch.contentType;

  let title: string | undefined;
  let description: string | undefined;
  let siteName: string | undefined;
  let canonicalUrl: string | undefined;
  let imageCandidate: string | undefined;
  const iconCandidates: string[] = [];

  if (isHtml) {
    const html = htmlFetch.buffer.toString('utf8');
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (titleMatch?.[1]) {
      title = decodeHtmlEntities(titleMatch[1]).slice(0, 200);
    }

    if (title && GATE_TITLES.has(title.trim().toLowerCase())) {
      const value = { ok: false, preview: null };
      putCache(trimmed, value);
      return value;
    }

    const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
    for (const tag of metaTags) {
      const attrs = parseAttributes(tag);
      const key = (attrs.property || attrs.name || '').toLowerCase();
      const content = attrs.content?.trim();
      if (!content) continue;
      if (key === 'og:title' || (key === 'twitter:title' && !title)) {
        title = content.slice(0, 200);
      } else if (key === 'og:description' || (key === 'twitter:description' && !description) || (key === 'description' && !description)) {
        description = content.slice(0, 320);
      } else if (key === 'og:site_name') {
        siteName = content.slice(0, 100);
      } else if (key === 'og:image' || (key === 'twitter:image' && !imageCandidate)) {
        imageCandidate = resolveMaybeUrl(content, htmlFetch.finalUrl);
      }
    }

    const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
    for (const tag of linkTags) {
      const attrs = parseAttributes(tag);
      const rel = (attrs.rel || '').toLowerCase();
      const href = resolveMaybeUrl(attrs.href, htmlFetch.finalUrl);
      if (!href) continue;
      if (rel === 'canonical' && !canonicalUrl) {
        canonicalUrl = href;
      } else if (/\bicon\b/.test(rel) || rel === 'apple-touch-icon' || rel === 'apple-touch-icon-precomposed') {
        iconCandidates.push(href);
      }
    }
  }

  try {
    iconCandidates.push(`${new URL(htmlFetch.finalUrl).origin}/favicon.ico`);
  } catch {
    // ignore
  }

  const uniqueIcons = Array.from(new Set(iconCandidates)).slice(0, 3);
  const [faviconDataUrl, imageDataUrl] = await Promise.all([
    (async () => {
      for (const iconUrl of uniqueIcons) {
        const data = await fetchImageAsDataUrl(iconUrl, MAX_FAVICON_BYTES, opts);
        if (data) return data;
      }
      return undefined;
    })(),
    imageCandidate ? fetchImageAsDataUrl(imageCandidate, MAX_IMAGE_BYTES, opts) : Promise.resolve(undefined),
  ]);

  const preview: DesktopLinkPreviewResult = {
    url: trimmed,
    hostname,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(imageDataUrl ? { imageDataUrl } : {}),
    ...(faviconDataUrl ? { faviconDataUrl } : {}),
  };

  const hasUseful = Boolean(title || description || imageDataUrl || faviconDataUrl);
  const value = hasUseful ? { ok: true, preview } : { ok: true, preview: { url: trimmed, hostname } };
  putCache(trimmed, value);
  return value;
}
