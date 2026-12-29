import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BoxManager, VncTargetResult } from '../../box/client.js';
import { cookie, isHttpsRequest } from '../../util/http.js';
import { injectVncEmbedBridge } from './bridge.js';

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

  function sendAsset(status: number, contentType: string, buf: Buffer): void {
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Content-Length': String(buf.length),
    };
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
      const upHeaders: Record<string, string> = { Accept: req.headers.accept ?? '*/*' };
      if (vncTarget.edgeCookie) upHeaders.Cookie = vncTarget.edgeCookie;
      if (vncTarget.token) upHeaders.Authorization = `Bearer ${vncTarget.token}`;
      const upstream = await boxManager.getFetchImpl()(target, { headers: upHeaders });
      let buf = Buffer.from(await upstream.arrayBuffer());
      const ext = asset.split('.').pop() ?? '';
      const contentType = upstream.headers.get('content-type') ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
      if (shouldInjectBridge && upstream.status >= 200 && upstream.status < 300) {
        buf = Buffer.from(injectVncEmbedBridge(buf.toString('utf8')), 'utf8');
      }
      sendAsset(upstream.status, contentType, buf);
      return true;
    } catch {
      // Fall through to the built-in viewer when remote noVNC is not running.
    }
  }

  if (isHtmlAsset) {
    const baseHtml = fallbackViewer(slot, vncTarget.isHost);
    const html = shouldInjectBridge ? injectVncEmbedBridge(baseHtml) : baseHtml;
    sendAsset(200, MIME_BY_EXT.html!, Buffer.from(html, 'utf8'));
    return true;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'vnc asset unavailable' }));
  return true;
}
