import dns from 'node:dns/promises';
import net from 'node:net';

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
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
  if (/^fc|^fd|^fe8|^fe9|^fea|^feb/.test(ip)) return true;
  return false;
}

function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const kind = net.isIP(clean);
  if (kind === 4) return isPrivateIpv4(clean);
  if (kind === 6) return isPrivateIpv6(clean);
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return null;
  }
  if (net.isIP(host)) {
    return isBlockedIpAddress(host) ? null : parsed;
  }
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records.length) return null;
    for (const rec of records) {
      if (isBlockedIpAddress(rec.address)) return null;
    }
    return parsed;
  } catch {
    return null;
  }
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

async function fetchSafeWithRedirects(
  initialUrl: string,
  timeoutMs: number,
  maxBytes: number,
  accept: string,
): Promise<{ finalUrl: string; contentType: string; buffer: Buffer } | null> {
  let current = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safeUrl = await assertSafePublicUrl(current);
    if (!safeUrl) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(safeUrl.toString(), {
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
        current = new URL(loc, safeUrl).toString();
        continue;
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }
      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      const buffer = await readBodyCapped(resp, maxBytes);
      if (!buffer) return null;
      return { finalUrl: safeUrl.toString(), contentType, buffer };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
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

async function fetchImageAsDataUrl(url: string, maxBytes: number): Promise<string | undefined> {
  const fetched = await fetchSafeWithRedirects(url, 3000, maxBytes, 'image/*,*/*;q=0.5');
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
    if (/<script\b/i.test(text)) return undefined;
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
): Promise<{ ok: boolean; preview: DesktopLinkPreviewResult | null }> {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return { ok: false, preview: null };

  const cached = previewCache.get(trimmed);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const safeTarget = await assertSafePublicUrl(trimmed);
  if (!safeTarget) {
    return { ok: false, preview: null };
  }

  const hostname = safeTarget.hostname.replace(/^www\./i, '');
  const htmlFetch = await fetchSafeWithRedirects(
    safeTarget.toString(),
    4500,
    MAX_HTML_BYTES,
    'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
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
        const data = await fetchImageAsDataUrl(iconUrl, MAX_FAVICON_BYTES);
        if (data) return data;
      }
      return undefined;
    })(),
    imageCandidate ? fetchImageAsDataUrl(imageCandidate, MAX_IMAGE_BYTES) : Promise.resolve(undefined),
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
