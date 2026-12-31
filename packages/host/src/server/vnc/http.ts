import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import type { BoxManager, VncTargetResult } from '../../box/client.js';
import {
  collectConfiguredTrustedUiOrigins,
  parseNormalizedOAuthOrigin,
} from '../../kernel/oauth/loopback.js';
import type { HostDatabase } from '../../storage/db.js';
import { cookie, isHttpsRequest } from '../../util/http.js';
import {
  assertSafeFetchAddresses,
  createPinnedFetch,
  isPrivateOrBlockedIp,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import { injectVncEmbedBridge } from './bridge.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;

export class VncTargetBlockedError extends Error {
  constructor(
    message: string,
    readonly kind: 'ssrf' | 'redirect',
  ) {
    super(message);
    this.name = 'VncTargetBlockedError';
  }
}

function normalizeHost(raw: string): string {
  return raw.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
}

function isLoopbackHostname(host: string): boolean {
  const h = normalizeHost(host);
  return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '::1';
}

function extractUrlHost(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  try {
    return normalizeHost(new URL(rawUrl).hostname);
  } catch {
    return null;
  }
}

function isConfiguredPrivateVncHost(
  hostname: string,
  boxManager: unknown,
  vncTarget: VncTargetResult & { privateNetwork?: boolean },
): { allowPrivate: boolean; allowLocalhost: boolean; hasRegistry: boolean } {
  if (vncTarget.privateNetwork === true) {
    return { allowPrivate: true, allowLocalhost: true, hasRegistry: true };
  }
  const bm = boxManager as {
    getConfig?: () => { hostVncUrl?: string };
    listRegisteredBoxes?: () => Array<{
      id: string;
      kind?: string;
      endpoint?: {
        url?: string;
        execUrl?: string;
        vncUrl?: string;
        desktopVncUrl?: string;
        host?: string;
        privateNetwork?: boolean;
      };
    }>;
  } | null;
  const hasRegistry =
    typeof bm?.getConfig === 'function' || typeof bm?.listRegisteredBoxes === 'function';
  if (hasRegistry) {
    if (vncTarget.isHost && typeof bm?.getConfig === 'function') {
      const hostVncHost = extractUrlHost(bm.getConfig().hostVncUrl);
      if (hostVncHost && hostVncHost === hostname) {
        return { allowPrivate: true, allowLocalhost: true, hasRegistry: true };
      }
    }
    if (typeof bm?.listRegisteredBoxes === 'function') {
      for (const box of bm.listRegisteredBoxes()) {
        if (vncTarget.boxId && box.id !== vncTarget.boxId) continue;
        if (box.kind !== 'local' && box.endpoint?.privateNetwork !== true) continue;
        const candidates = [
          box.endpoint?.host ? normalizeHost(box.endpoint.host) : null,
          extractUrlHost(box.endpoint?.url),
          extractUrlHost(box.endpoint?.execUrl),
          extractUrlHost(box.endpoint?.vncUrl),
          extractUrlHost(box.endpoint?.desktopVncUrl),
        ].filter((h): h is string => Boolean(h));
        if (candidates.includes(hostname)) {
          return { allowPrivate: true, allowLocalhost: true, hasRegistry: true };
        }
      }
    }
    return { allowPrivate: false, allowLocalhost: false, hasRegistry: true };
  }
  // Minimal unit-test stub without BoxManager registry/config methods:
  // never allow private/loopback when forwarding credentials; only permit loopback without credentials.
  const hasCreds = Boolean(vncTarget.token || vncTarget.edgeCookie);
  if (!hasCreds && isLoopbackHostname(hostname)) {
    return { allowPrivate: false, allowLocalhost: true, hasRegistry: false };
  }
  return { allowPrivate: false, allowLocalhost: false, hasRegistry: false };
}

export async function resolveSafeVncTarget(
  rawUrl: string,
  boxManager: unknown,
  vncTarget: VncTargetResult & { privateNetwork?: boolean },
  lookupFn?: DnsLookupFn,
): Promise<{
  url: URL;
  addresses: LookupAddress[];
  allowPrivate: boolean;
  allowLocalhost: boolean;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new VncTargetBlockedError(`Invalid VNC target URL: ${rawUrl}`, 'ssrf');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VncTargetBlockedError(`Unsupported VNC protocol: ${parsed.protocol}`, 'ssrf');
  }
  const hostname = normalizeHost(parsed.hostname);
  if (!hostname || hostname === 'metadata' || hostname === 'metadata.google.internal') {
    throw new VncTargetBlockedError(`SSRF blocked VNC host: ${hostname || 'empty'}`, 'ssrf');
  }
  const { allowPrivate, allowLocalhost } = isConfiguredPrivateVncHost(hostname, boxManager, vncTarget);
  if (hostname === 'host.docker.internal' && allowPrivate) {
    const resolved = lookupFn ? await lookupFn(hostname) : await dns.lookup(hostname, { all: true });
    const addresses: LookupAddress[] = [];
    for (const entry of resolved) {
      if (isPrivateOrBlockedIp(entry.address, true, true)) {
        throw new VncTargetBlockedError(`SSRF blocked VNC IP ${entry.address} for ${hostname}`, 'ssrf');
      }
      addresses.push({
        address: entry.address,
        family: entry.family === 6 || net.isIPv6(entry.address) ? 6 : 4,
      });
    }
    return { url: parsed, addresses, allowPrivate, allowLocalhost };
  }
  try {
    const { url, addresses } = await assertSafeFetchAddresses(
      rawUrl,
      allowLocalhost,
      lookupFn,
      allowPrivate,
    );
    return { url, addresses, allowPrivate, allowLocalhost };
  } catch (err) {
    throw new VncTargetBlockedError(err instanceof Error ? err.message : String(err), 'ssrf');
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function resolveVncFramingPolicy(
  req: IncomingMessage,
  url: URL,
  boxManager: Pick<BoxManager, 'getFetchImpl'>,
): { cspHeader: string; trustedOrigins: string[] } {
  const db = (boxManager as { db?: HostDatabase }).db;
  const configured = collectConfiguredTrustedUiOrigins(db);
  const hostOrigins = new Set<string>();

  const reqProto = isHttpsRequest(req) ? 'https' : 'http';
  const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (reqHost) {
    const parsedHostOrigin = parseNormalizedOAuthOrigin(`${reqProto}://${reqHost}`);
    if (parsedHostOrigin) hostOrigins.add(parsedHostOrigin);
  }
  const urlOrigin = parseNormalizedOAuthOrigin(url.origin);
  if (urlOrigin) hostOrigins.add(urlOrigin);

  const exactOrigins = [...new Set([...hostOrigins, ...configured])];
  const frameAncestors = [
    "'self'",
    ...exactOrigins,
    'http://localhost:*',
    'http://127.0.0.1:*',
    'http://[::1]:*',
    'https://localhost:*',
    'https://127.0.0.1:*',
    'https://[::1]:*',
    'capacitor://localhost',
    'ionic://localhost',
    'rokbot-app://app',
  ];
  const dedupedAncestors = [...new Set(frameAncestors)];
  return {
    cspHeader: `frame-ancestors ${dedupedAncestors.join(' ')}`,
    trustedOrigins: exactOrigins,
  };
}

function injectTrustedOriginsMeta(html: string, trustedOrigins: readonly string[]): string {
  const cleaned = html.replace(/<meta\s+name=["']rokbot-vnc-trusted-origins["'][^>]*>\s*/gi, '');
  const metaTag = `<meta name="rokbot-vnc-trusted-origins" content="${escapeHtmlAttr(JSON.stringify([...trustedOrigins]))}" />`;
  if (/<script\s+id=["']rokbot-vnc-embed-bridge["']/i.test(cleaned)) {
    return cleaned.replace(/<script\s+id=["']rokbot-vnc-embed-bridge["']/i, (m) => `${metaTag}\n${m}`);
  }
  if (/<\/head>/i.test(cleaned)) {
    return cleaned.replace(/<\/head>/i, (m) => `${metaTag}\n${m}`);
  }
  return `${metaTag}\n${cleaned}`;
}

const MIME_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  wav: 'audio/wav',
  map: 'application/json',
};

export function sendVncDisabledPage(res: ServerResponse, scope: 'host' | 'bot'): void {
  const message = scope === 'host'
    ? 'on this Host (<code>mode=none</code>).</p><p>Switch to <code>local</code>, <code>host</code>, or <code>remote</code> mode in the Admin Console to enable it.'
    : 'for this Bot or user (<code>mode=none</code>).';
  const html = Buffer.from(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>RokBot — No-Box Mode</title><style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head><body><div class="card"><h2>No-Box Mode</h2><p>Cloud Computer (Box) is disabled ${message}</p></div></body></html>`,
    'utf8',
  );
  res.writeHead(503, {
    'Content-Type': MIME_BY_EXT.html!,
    'Cache-Control': 'no-store',
    'Content-Length': String(html.length),
  });
  res.end(html);
}

function fallbackViewer(slot: 'desktop' | 'fork', isHost: boolean): string {
  return isHost
    ? `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Host Box (${slot})</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}
.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}
code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head>
<body><div class="card"><h2>Host Box Mode</h2>
<p>This Host is running directly on the deployment machine (<code>mode=host</code>).</p>
<p>Shell and file tools are active; configure <code>ROKBOT_HOST_BOX_VNC_URL</code> for live desktop streaming.</p></div></body></html>`
    : `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Box Viewer (${slot})</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}
.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}
code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head>
<body><div class="card"><h2>RokBot Computer (${slot})</h2>
<p>VNC proxy slot <code>${slot}</code> is active.</p>
<p>Start <code>boxd</code> with noVNC or configure <code>ROKBOT_BOX_VNC_URL</code> for live framebuffer streaming.</p></div></body></html>`;
}

export async function proxyVncAsset(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  boxManager: Pick<BoxManager, 'getFetchImpl'>,
  { slot, asset }: { slot: 'desktop' | 'fork'; asset: string },
  effectiveTicket: string | undefined,
  vncTarget: VncTargetResult,
): Promise<boolean> {
  const isHtmlAsset = asset.endsWith('.html');
  const shouldInjectBridge = isHtmlAsset && url.searchParams.get('raw') !== '1';
  const framingPolicy = isHtmlAsset ? resolveVncFramingPolicy(req, url, boxManager) : null;

  function sendAsset(status: number, contentType: string, buf: Buffer): void {
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Content-Length': String(buf.length),
    };
    if (framingPolicy) {
      headers['Content-Security-Policy'] = framingPolicy.cspHeader;
      if (typeof res.removeHeader === 'function') {
        res.removeHeader('X-Frame-Options');
      }
    }
    if (effectiveTicket) {
      headers['Set-Cookie'] = cookie(`rokbot_vnc_${slot}`, effectiveTicket, {
        path: `/vnc/${slot}/`,
        maxAgeSec: 600,
        sameSite: 'Strict',
        secure: isHttpsRequest(req),
      });
    }
    res.writeHead(status, headers);
    res.end(buf);
  }

  const remoteOrigin = vncTarget.origin;
  if (remoteOrigin) {
    try {
      const target = new URL(`${remoteOrigin.replace(/\/+$/, '')}/${asset}${url.search}`);
      const { url: safeTarget, addresses } = await resolveSafeVncTarget(
        target.toString(),
        boxManager,
        vncTarget,
      );
      const upHeaders: Record<string, string> = { Accept: req.headers.accept ?? '*/*' };
      if (vncTarget.edgeCookie) upHeaders.Cookie = vncTarget.edgeCookie;
      if (vncTarget.token) upHeaders.Authorization = `Bearer ${vncTarget.token}`;
      const rawFetch = boxManager.getFetchImpl();
      const customFetch = rawFetch !== NATIVE_FETCH && rawFetch !== globalThis.fetch;
      const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
      const fetchFn: typeof fetch =
        !customFetch && !isMockedDns
          ? (createPinnedFetch(addresses) as typeof fetch)
          : !customFetch
            ? (createPinnedFetch(addresses) as typeof fetch)
            : rawFetch;
      const upstream = await fetchFn(safeTarget.toString(), {
        headers: upHeaders,
        redirect: 'error',
      });
      if ((upstream.status >= 300 && upstream.status < 400) || upstream.type === 'opaqueredirect') {
        await upstream.body?.cancel?.().catch(() => {});
        throw new VncTargetBlockedError(`VNC upstream unexpected redirect (HTTP ${upstream.status})`, 'redirect');
      }
      let buf = Buffer.from(await upstream.arrayBuffer());
      const ext = asset.split('.').pop() ?? '';
      const contentType = upstream.headers.get('content-type') ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
      if (shouldInjectBridge && upstream.status >= 200 && upstream.status < 300) {
        const bridged = injectVncEmbedBridge(buf.toString('utf8'));
        const withOrigins = framingPolicy
          ? injectTrustedOriginsMeta(bridged, framingPolicy.trustedOrigins)
          : bridged;
        buf = Buffer.from(withOrigins, 'utf8');
      }
      sendAsset(upstream.status, contentType, buf);
      return true;
    } catch (err) {
      if (err instanceof VncTargetBlockedError) {
        res.writeHead(err.kind === 'ssrf' ? 403 : 502, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: err.message }));
        return true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/unexpected redirect/i.test(msg)) {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: msg }));
        return true;
      }
      // Fall through to the built-in viewer when remote noVNC is not running.
    }
  }

  if (isHtmlAsset) {
    const baseHtml = fallbackViewer(slot, vncTarget.isHost);
    const bridged = shouldInjectBridge ? injectVncEmbedBridge(baseHtml) : baseHtml;
    const html = shouldInjectBridge && framingPolicy
      ? injectTrustedOriginsMeta(bridged, framingPolicy.trustedOrigins)
      : bridged;
    sendAsset(200, MIME_BY_EXT.html!, Buffer.from(html, 'utf8'));
    return true;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'vnc asset unavailable' }));
  return true;
}
