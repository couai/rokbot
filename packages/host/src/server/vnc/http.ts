import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import type { BoxManager, VncTargetResult } from '../../box/client.js';
import { redactBoxSecrets } from '../../box/registry.js';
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

export const DEFAULT_VNC_UPSTREAM_HTTP_TIMEOUT_MS = 8_000;

export type VncFallbackErrorCode =
  | 'vnc_not_configured'
  | 'vnc_upstream_unreachable'
  | 'vnc_upstream_timeout'
  | 'vnc_upstream_http_error';

interface VncFallbackErrorInfo {
  status: number;
  code: VncFallbackErrorCode;
  summaryZh: string;
  summaryEn: string;
  hintZh: string;
  hintEn: string;
  detail: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeOriginForDisplay(rawOrigin: string | null): string | null {
  if (!rawOrigin) return null;
  try {
    const parsed = new URL(rawOrigin);
    const cleanPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return rawOrigin.replace(/\/\/[^@/]+@/, '//');
  }
}

function extractErrorCauseCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const rec = err as { code?: unknown; cause?: unknown };
  if (typeof rec.code === 'string' && rec.code) return rec.code;
  if (rec.cause && typeof rec.cause === 'object') {
    const causeCode = (rec.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && causeCode) return causeCode;
  }
  return '';
}

function isVncTimeoutError(err: unknown, causeCode: string, msg: string): boolean {
  const errName = err && typeof err === 'object' ? String((err as { name?: unknown }).name ?? '') : '';
  if (errName === 'TimeoutError' || errName === 'AbortError') return true;
  const normalizedCode = causeCode.toUpperCase();
  if (
    normalizedCode === 'ETIMEDOUT' ||
    normalizedCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    normalizedCode === 'UND_ERR_HEADERS_TIMEOUT'
  ) {
    return true;
  }
  return /timed?\s*out/i.test(msg);
}

function describeVncError(
  err: unknown,
  remoteOrigin: string | null,
  vncTarget: VncTargetResult,
  upstreamStatus?: number,
): VncFallbackErrorInfo {
  const secrets = [vncTarget.token, vncTarget.edgeCookie, vncTarget.vncPassword];
  if (!remoteOrigin) {
    const rawReason = vncTarget.reason?.trim();
    return {
      status: 503,
      code: 'vnc_not_configured',
      summaryZh: '这台电脑还没有开启或配置桌面画面。',
      summaryEn: 'Desktop streaming is not configured for this computer.',
      hintZh: '这不是你的网络问题：请在管理后台「执行环境」中检查 VNC / 桌面地址配置（ROKBOT_BOX_VNC_URL / ROKBOT_BOX_DESKTOP_VNC_URL），或确认该节点已开启桌面功能。',
      hintEn: 'This is a Host configuration state rather than your network: configure the VNC URL in Admin Console → Execution Environment, or verify desktop streaming is enabled.',
      detail: redactBoxSecrets(
        rawReason
          ? `${rawReason} (ROKBOT_BOX_VNC_URL / desktopVncUrl unset)`
          : 'VNC target origin is null (ROKBOT_BOX_VNC_URL / desktopVncUrl unset)',
        secrets,
      ),
    };
  }
  if (typeof upstreamStatus === 'number' && upstreamStatus >= 400) {
    return {
      status: upstreamStatus >= 500 ? upstreamStatus : 502,
      code: 'vnc_upstream_http_error',
      summaryZh: '电脑桌面服务返回异常，可能正在启动或重启中。',
      summaryEn: `Desktop stream service returned HTTP ${upstreamStatus}.`,
      hintZh: '通常不是你的网络问题，而是桌面服务尚未就绪或反代上游暂不可用。请稍等几秒后点击「立即重试」。',
      hintEn: 'The desktop service inside the computer may still be starting or restarting. Wait a few seconds and click Retry.',
      detail: redactBoxSecrets(
        `Upstream HTTP ${upstreamStatus} from ${sanitizeOriginForDisplay(remoteOrigin) ?? remoteOrigin}`,
        secrets,
      ),
    };
  }
  const causeCode = extractErrorCauseCode(err);
  const msg = err instanceof Error ? err.message : String(err ?? 'Unknown connection error');
  const causeMsg =
    err && typeof err === 'object' && (err as { cause?: unknown }).cause instanceof Error
      ? ((err as { cause: Error }).cause.message ?? '')
      : '';
  const parts = [causeCode, msg, causeMsg && causeMsg !== msg ? causeMsg : ''].filter(Boolean);
  const detail = redactBoxSecrets(parts.join(': ') || 'Failed to connect to upstream noVNC', secrets);

  if (isVncTimeoutError(err, causeCode, `${msg} ${causeMsg}`)) {
    return {
      status: 504,
      code: 'vnc_upstream_timeout',
      summaryZh: '连接电脑桌面服务超时，电脑可能还在启动中。',
      summaryEn: 'Timed out connecting to the desktop streaming service.',
      hintZh: '可能是电脑还在启动尚未就绪，或服务端/反代未开放桌面端口（如 6080/6081）。可稍等片刻点击「立即重试」。',
      hintEn: 'The computer may still be booting, or the Host cannot reach the VNC port (e.g. 6080/6081). Wait a moment and click Retry.',
      detail,
    };
  }

  return {
    status: 502,
    code: 'vnc_upstream_unreachable',
    summaryZh: '电脑还在启动中，或桌面服务（noVNC）暂未连上。',
    summaryEn: 'Desktop stream service is temporarily unreachable.',
    hintZh: '不一定代表你的网络有问题；常见原因包括桌面服务尚未启动、noVNC 未运行或端口未放通。请稍等几秒后点击「立即重试」。',
    hintEn: 'Usually not your internet connection: the desktop service may still be booting, stopped, or unreachable on its VNC port. Wait a moment and click Retry.',
    detail,
  };
}

function hostBoxModeViewer(slot: 'desktop' | 'fork'): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Host Box (${slot})</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}
.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}
code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head>
<body><div class="card"><h2>Host Box Mode</h2>
<p>This Host is running directly on the deployment machine (<code>mode=host</code>).</p>
<p>Shell and file tools are active; configure <code>ROKBOT_HOST_BOX_VNC_URL</code> for live desktop streaming.</p></div></body></html>`;
}

function fallbackViewer(
  slot: 'desktop' | 'fork',
  isHost: boolean,
  errorInfo?: VncFallbackErrorInfo,
  remoteOrigin?: string | null,
): string {
  if (isHost && !errorInfo) {
    return hostBoxModeViewer(slot);
  }
  const info: VncFallbackErrorInfo = errorInfo ?? {
    status: 503,
    code: 'vnc_not_configured',
    summaryZh: '电脑画面暂时连不上，可能还在启动中。',
    summaryEn: 'Desktop stream is temporarily unavailable.',
    hintZh: '请稍等片刻后点击「立即重试」。',
    hintEn: 'Please wait a moment and click Retry.',
    detail: 'VNC upstream unavailable',
  };
  const titleZh =
    info.code === 'vnc_not_configured' ? '未配置电脑桌面画面' : '电脑画面暂时连不上';
  const titleEn =
    info.code === 'vnc_not_configured' ? 'Desktop Not Configured' : 'Desktop Unavailable';
  const metaPayload = JSON.stringify({
    code: info.code,
    status: info.status,
    reason: info.detail,
    message: info.summaryZh,
    messageZh: info.summaryZh,
    messageEn: info.summaryEn,
    hintZh: info.hintZh,
    hintEn: info.hintEn,
    slot,
    retryable: true,
  });
  const safeOrigin = sanitizeOriginForDisplay(remoteOrigin ?? null) ?? '(未配置 / not configured)';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="rokbot-vnc-error" content="${escapeHtmlAttr(metaPayload)}" />
<title>${escapeHtml(titleZh)} · ${escapeHtml(titleEn)} · RokBot</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>
  body{margin:0;background:#141414;color:#f4f4f5;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
  .card{padding:22px 24px;border:1px solid rgba(255,255,255,0.12);border-radius:16px;background:#1c1c1f;max-width:440px;width:100%;text-align:center;box-shadow:0 12px 32px rgba(0,0,0,0.45)}
  h2{margin:0 0 4px;font-size:16px;font-weight:600;color:#fff}
  .en-title{margin:0 0 12px;font-size:12px;color:rgba(244,244,245,0.55)}
  .desc{margin:0 0 6px;font-size:13px;color:rgba(244,244,245,0.9)}
  .desc-en{margin:0 0 10px;font-size:12px;color:rgba(244,244,245,0.62)}
  .hint{margin:0 0 14px;padding:10px 12px;border-radius:10px;background:rgba(255,255,255,0.04);font-size:12px;color:rgba(244,244,245,0.75);text-align:left;line-height:1.5}
  .hint-en{margin-top:4px;font-size:11.5px;color:rgba(244,244,245,0.52)}
  .sub{margin:0 0 14px;font-size:12px;color:rgba(244,244,245,0.55)}
  .btn{appearance:none;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.14);color:#fff;border-radius:999px;padding:7px 18px;font-size:13px;font-weight:600;cursor:pointer}
  .btn:hover{background:rgba(255,255,255,0.22)}
  details{margin-top:14px;text-align:left;border-top:1px solid rgba(255,255,255,0.08);padding-top:10px}
  summary{cursor:pointer;font-size:12px;color:rgba(244,244,245,0.55);user-select:none;text-align:center}
  .tech{margin:8px 0 0;padding:10px;border-radius:10px;background:#111215;color:#a1a1aa;font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-word;white-space:pre-wrap}
</style></head>
<body><div class="card">
  <h2>${escapeHtml(titleZh)}</h2>
  <div class="en-title">${escapeHtml(titleEn)}</div>
  <p class="desc">${escapeHtml(info.summaryZh)}</p>
  <p class="desc-en">${escapeHtml(info.summaryEn)}</p>
  <div class="hint">
    <div>${escapeHtml(info.hintZh)}</div>
    <div class="hint-en">${escapeHtml(info.hintEn)}</div>
  </div>
  <p class="sub" id="rokbot-vnc-retry-hint">${info.code === 'vnc_not_configured' ? '请检查配置后重试 / Check settings and retry' : '5 秒后自动重试… / Retrying in 5s…'}</p>
  <button type="button" class="btn" id="rokbot-vnc-retry-btn">立即重试 / Retry</button>
  <details>
    <summary>查看技术细节 / Technical details</summary>
    <pre class="tech">code: ${escapeHtml(info.code)} (HTTP ${info.status})
slot: ${escapeHtml(slot)}
origin: ${escapeHtml(safeOrigin)}
reason: ${escapeHtml(info.detail)}</pre>
  </details>
</div>
<script>
(function(){
  var btn = document.getElementById('rokbot-vnc-retry-btn');
  var hint = document.getElementById('rokbot-vnc-retry-hint');
  var errorCode = ${JSON.stringify(info.code)};
  var isEmbedded = false;
  try {
    isEmbedded = (window.parent && window.parent !== window)
      || Boolean(window.RokBotVncBridge || window.RokBotVNCBridge)
      || Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rokbotVnc);
  } catch (_e) { isEmbedded = true; }
  if (btn) {
    btn.addEventListener('click', function(){ window.location.reload(); });
  }
  if (errorCode === 'vnc_not_configured') {
    return;
  }
  if (isEmbedded) {
    if (hint) hint.textContent = '可点击上方按钮立即重试 / Click Retry to reconnect';
    return;
  }
  var sec = 5;
  var timer = setInterval(function(){
    sec -= 1;
    if (sec <= 0) {
      clearInterval(timer);
      window.location.reload();
      return;
    }
    if (hint) hint.textContent = sec + ' 秒后自动重试… / Retrying in ' + sec + 's…';
  }, 1000);
})();
</script>
</body></html>`;
}

export async function proxyVncAsset(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  boxManager: Pick<BoxManager, 'getFetchImpl'>,
  { slot, asset }: { slot: 'desktop' | 'fork'; asset: string },
  effectiveTicket: string | undefined,
  vncTarget: VncTargetResult,
  opts?: { timeoutMs?: number },
): Promise<boolean> {
  const isHtmlAsset = asset.endsWith('.html');
  const shouldInjectBridge = isHtmlAsset && url.searchParams.get('raw') !== '1';
  const framingPolicy = isHtmlAsset ? resolveVncFramingPolicy(req, url, boxManager) : null;
  const wantsJson =
    url.searchParams.get('format') === 'json' ||
    (typeof req.headers.accept === 'string' &&
      req.headers.accept.includes('application/json') &&
      !req.headers.accept.includes('text/html'));
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_VNC_UPSTREAM_HTTP_TIMEOUT_MS;

  function sendAsset(
    status: number,
    contentType: string,
    buf: Buffer,
    extraHeaders?: Record<string, string>,
  ): void {
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Content-Length': String(buf.length),
      ...extraHeaders,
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
  let upstreamError: VncFallbackErrorInfo | null = null;

  if (remoteOrigin) {
    const ac = new AbortController();
    const timer = setTimeout(() => {
      ac.abort(new DOMException(`Upstream VNC request timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();
    const onClientClose = (): void => {
      if (!res.writableEnded) {
        ac.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };
    if (typeof res.on === 'function') {
      res.on('close', onClientClose);
    }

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
        signal: ac.signal,
      });
      if ((upstream.status >= 300 && upstream.status < 400) || upstream.type === 'opaqueredirect') {
        await upstream.body?.cancel?.().catch(() => {});
        throw new VncTargetBlockedError(`VNC upstream unexpected redirect (HTTP ${upstream.status})`, 'redirect');
      }
      if (isHtmlAsset && (upstream.status >= 500 || upstream.status === 404)) {
        await upstream.body?.cancel?.().catch(() => {});
        upstreamError = describeVncError(null, remoteOrigin, vncTarget, upstream.status);
        console.warn(
          `[rokbot-vnc] Upstream HTTP ${upstream.status} (${upstreamError.code}) slot=${slot} origin=${sanitizeOriginForDisplay(remoteOrigin)} boxId=${vncTarget.boxId ?? 'unknown'}`,
        );
      } else {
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
      }
    } catch (err) {
      if (err instanceof VncTargetBlockedError) {
        res.writeHead(err.kind === 'ssrf' ? 403 : 502, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-RokBot-Vnc-Error': err.kind === 'ssrf' ? 'vnc_target_blocked' : 'vnc_upstream_redirect',
        });
        res.end(JSON.stringify({
          error: err.message,
          code: err.kind === 'ssrf' ? 'vnc_target_blocked' : 'vnc_upstream_redirect',
        }));
        return true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/unexpected redirect/i.test(msg)) {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-RokBot-Vnc-Error': 'vnc_upstream_redirect',
        });
        res.end(JSON.stringify({ error: msg, code: 'vnc_upstream_redirect' }));
        return true;
      }
      if (res.writableEnded) {
        return true;
      }
      upstreamError = describeVncError(err, remoteOrigin, vncTarget);
      console.warn(
        `[rokbot-vnc] Upstream fetch failed (${upstreamError.code}) slot=${slot} origin=${sanitizeOriginForDisplay(remoteOrigin)} boxId=${vncTarget.boxId ?? 'unknown'}: ${upstreamError.detail}`,
      );
    } finally {
      clearTimeout(timer);
      if (typeof res.off === 'function') {
        res.off('close', onClientClose);
      }
    }
  } else if (!vncTarget.isHost) {
    upstreamError = describeVncError(null, null, vncTarget);
    console.warn(
      `[rokbot-vnc] VNC target unconfigured (${upstreamError.code}) slot=${slot} boxId=${vncTarget.boxId ?? 'unknown'}: ${upstreamError.detail}`,
    );
  }

  if (vncTarget.isHost && !remoteOrigin && isHtmlAsset) {
    const baseHtml = hostBoxModeViewer(slot);
    const bridged = shouldInjectBridge ? injectVncEmbedBridge(baseHtml) : baseHtml;
    const html = shouldInjectBridge && framingPolicy
      ? injectTrustedOriginsMeta(bridged, framingPolicy.trustedOrigins)
      : bridged;
    sendAsset(200, MIME_BY_EXT.html!, Buffer.from(html, 'utf8'));
    return true;
  }

  const errorInfo = upstreamError ?? describeVncError(null, remoteOrigin, vncTarget);
  const errorHeaders = {
    'X-RokBot-Vnc-Error': errorInfo.code,
    'X-RokBot-Vnc-Reason': encodeURIComponent(errorInfo.detail).slice(0, 512),
  };

  if (wantsJson || !isHtmlAsset) {
    sendAsset(
      errorInfo.status,
      MIME_BY_EXT.json!,
      Buffer.from(
        JSON.stringify({
          error: isHtmlAsset ? errorInfo.summaryEn : 'vnc asset unavailable',
          code: errorInfo.code,
          reason: errorInfo.detail,
          summaryZh: errorInfo.summaryZh,
          summaryEn: errorInfo.summaryEn,
          hintZh: errorInfo.hintZh,
          hintEn: errorInfo.hintEn,
          slot,
          origin: sanitizeOriginForDisplay(remoteOrigin),
          boxId: vncTarget.boxId ?? null,
          retryable: true,
        }),
        'utf8',
      ),
      errorHeaders,
    );
    return true;
  }

  const baseHtml = fallbackViewer(slot, vncTarget.isHost, errorInfo, remoteOrigin);
  const bridged = shouldInjectBridge ? injectVncEmbedBridge(baseHtml) : baseHtml;
  const html = shouldInjectBridge && framingPolicy
    ? injectTrustedOriginsMeta(bridged, framingPolicy.trustedOrigins)
    : bridged;
  sendAsset(errorInfo.status, MIME_BY_EXT.html!, Buffer.from(html, 'utf8'), errorHeaders);
  return true;
}
