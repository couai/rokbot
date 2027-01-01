import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../../auth/service.js';
import { HttpError, isHttpsRequest, validateSameOriginCookieRequest } from '../../util/http.js';
import {
  AGY_REMOTE_MACHINE_COOKIE,
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  AGY_REMOTE_SESSION_COOKIE,
} from './constants.js';
import { invalidateAgyUpstreamCache, resolveAgyTarget } from './discovery.js';
import { renderAgyOfflineHtml, rewriteAgyHtml, rewriteManifestJson } from './pages.js';
import { getMachineCookie, getMachineFromReferer, rewriteHeaderUrl, stripTicketFromPath } from './proxy-request.js';
import { checkAgyAuth, SESSION_TTL_MS, type AgyRemoteHttpDeps } from './session.js';

export const MAX_AGY_BUFFERED_RESPONSE_BYTES = 16 * 1024 * 1024;
export const AGY_HTTP_UPSTREAM_TIMEOUT_MS = 30_000;

function wantsAgyHtmlResponse(req: IncomingMessage): boolean {
  return String(req.headers.accept ?? '').toLowerCase().includes('text/html');
}

function sendAgyOfflineResponse(
  req: IncomingMessage,
  res: ServerResponse,
  message: string,
  setCookieHeader?: string[],
): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const headers: http.OutgoingHttpHeaders = { 'Cache-Control': 'no-store' };
  if (setCookieHeader && setCookieHeader.length > 0) {
    headers['Set-Cookie'] = setCookieHeader;
  }
  if (wantsAgyHtmlResponse(req)) {
    headers['Content-Type'] = 'text/html; charset=utf-8';
    res.writeHead(502, headers);
    res.end(renderAgyOfflineHtml(message));
  } else {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    res.writeHead(502, headers);
    res.end(JSON.stringify({ ok: false, error: message }));
  }
}

function isLoopbackRequestHost(rawHost: string | undefined): boolean {
  if (!rawHost) return false;
  const hostOnly = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    .replace(/:\d+$/, '');
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost' || hostOnly === '::1';
}

function isCrossOriginIframeHint(req: IncomingMessage): boolean {
  const secFetchDest = String(req.headers['sec-fetch-dest'] ?? '').trim().toLowerCase();
  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (secFetchDest === 'iframe' && secFetchSite !== 'same-origin') {
    return true;
  }
  return secFetchSite === 'cross-site';
}

function readReqBodyBuffer(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      resolve(Buffer.alloc(0));
      return;
    }
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > maxBytes) {
      const err = new HttpError(413, 'Request body too large');
      req.destroy(err);
      reject(err);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        const err = new HttpError(413, 'Request body too large');
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function handleAgyRemoteHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext | null,
  deps: AgyRemoteHttpDeps,
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== AGY_REMOTE_MOUNT_PREFIX && !pathname.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
    return false;
  }

  // Strip global X-Frame-Options: SAMEORIGIN so cross-origin iframes (desktop/web) can mount agy-remote,
  // including 401/403/502 error responses.
  res.removeHeader('X-Frame-Options');

  const plugin = deps.engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
  if (!plugin || !plugin.enabled) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'agy-remote plugin is not enabled' }));
    return true;
  }

  const authCheck = checkAgyAuth(req, url, auth, deps);
  if (!authCheck.ok) {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    if (wantsHtml) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:40px;text-align:center"><h2>需要登录 RokBot</h2><p>请从 RokBot 插件市场或快捷入口打开反重力远程。</p></body>');
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'authentication required for agy-remote' }));
    }
    return true;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const csrfErr = validateSameOriginCookieRequest(req, { isBearerAuth: authCheck.isBearerAuth });
    if (csrfErr) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: csrfErr }));
      return true;
    }
  }

  const cookiesToSet: string[] = [];
  const isHttps = isHttpsRequest(req);
  const useSameSiteNone = isHttps || (isLoopbackRequestHost(req.headers.host) && isCrossOriginIframeHint(req));
  const cookieAttrs = `Path=${AGY_REMOTE_MOUNT_PREFIX}; HttpOnly; SameSite=${useSameSiteNone ? 'None; Secure' : 'Lax'}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
  if (authCheck.setCookieValue) {
    cookiesToSet.push(
      `${AGY_REMOTE_SESSION_COOKIE}=${encodeURIComponent(authCheck.setCookieValue)}; ${cookieAttrs}`,
    );
  }
  const queryMachine = url.searchParams.get('machine')?.trim() || null;
  if (queryMachine) {
    cookiesToSet.push(
      `${AGY_REMOTE_MACHINE_COOKIE}=${encodeURIComponent(queryMachine)}; ${cookieAttrs}`,
    );
  }
  const refererMachine = getMachineFromReferer(req.headers.referer);
  const preferredMachineId = queryMachine ?? refererMachine ?? getMachineCookie(req.headers.cookie);

  if (pathname === AGY_REMOTE_MOUNT_PREFIX) {
    const headers: Record<string, string | string[]> = {
      Location: `${AGY_REMOTE_MOUNT_PREFIX}/${url.search}`,
      'Cache-Control': 'no-store',
    };
    if (cookiesToSet.length > 0) headers['Set-Cookie'] = cookiesToSet;
    res.writeHead(302, headers);
    res.end();
    return true;
  }

  const target = await resolveAgyTarget(plugin.config, deps.runtime, authCheck.userId, preferredMachineId, {
    allowMachineFallback: !queryMachine,
    userRole: authCheck.userRole,
  });
  const reqSubPath = stripTicketFromPath(req.url || `${pathname}${url.search}`);
  if (
    target &&
    authCheck.userRole !== 'admin' &&
    (target.transport === 'local-hub' || target.transport === 'legacy-proxy') &&
    (reqSubPath.startsWith('/__agy_lan/') ||
      reqSubPath.startsWith('/__lan/') ||
      reqSubPath.startsWith('/__agy_brain/') ||
      reqSubPath.startsWith('/__agy_caffeinate'))
  ) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'admin permission required for host-local proxy endpoint' }));
    return true;
  }
  if (!target) {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    const headers: Record<string, string | string[]> = { 'Cache-Control': 'no-store' };
    if (cookiesToSet.length > 0) headers['Set-Cookie'] = cookiesToSet;
    if (wantsHtml) {
      headers['Content-Type'] = 'text/html; charset=utf-8';
      res.writeHead(502, headers);
      res.end(renderAgyOfflineHtml());
    } else {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      res.writeHead(502, headers);
      res.end(JSON.stringify({ ok: false, error: 'agy-remote upstream unreachable' }));
    }
    return true;
  }

  const defaultLang = plugin.config.defaultLang === 'en' ? 'en' : 'zh';
  const effectiveMachineId = target.machineId ?? preferredMachineId ?? null;
  const upstreamPath = stripTicketFromPath(req.url || `${pathname}${url.search}`);
  const isLikelyRewrite =
    req.method === 'GET' &&
    (upstreamPath === '/' ||
      upstreamPath.startsWith('/c/') ||
      upstreamPath.startsWith('/__lan/') ||
      upstreamPath.startsWith('/__agy_manifest.webmanifest') ||
      String(req.headers.accept ?? '').includes('text/html'));

  const isStreamingContentType = (ct: string): boolean =>
    ct.includes('text/event-stream') ||
    ct.includes('application/connect+') ||
    ct.includes('application/grpc') ||
    ct.includes('application/x-ndjson');

  if (target.kind === 'tunnel') {
    if (!deps.runtime) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'agy-remote tunnel runtime unavailable' }));
      return true;
    }
    const fwdHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
    if (isLikelyRewrite) fwdHeaders['accept-encoding'] = 'identity';
    delete fwdHeaders['authorization'];
    delete fwdHeaders['cookie'];
    delete fwdHeaders['x-forwarded-host'];
    delete fwdHeaders['x-forwarded-proto'];
    delete fwdHeaders['connection'];
    delete fwdHeaders['keep-alive'];
    delete fwdHeaders['transfer-encoding'];
    delete fwdHeaders['upgrade'];
    delete fwdHeaders['proxy-connection'];
    const reqBody = await readReqBodyBuffer(req);
    if (reqBody.length > 0) {
      fwdHeaders['content-length'] = String(reqBody.length);
    } else {
      delete fwdHeaders['content-length'];
    }
    const sanitizeTunnelHeaders = (hdrs: Record<string, string | string[]>) => {
      const outHeaders: Record<string, string | string[]> = { ...hdrs };
      delete outHeaders['content-security-policy'];
      delete outHeaders['content-security-policy-report-only'];
      delete outHeaders['x-frame-options'];
      delete outHeaders['strict-transport-security'];
      // Strip hop-by-hop headers so streaming works cleanly across HTTP/1.1 Tailcat and HTTP/2 Caddy.
      delete outHeaders['connection'];
      delete outHeaders['keep-alive'];
      delete outHeaders['transfer-encoding'];
      delete outHeaders['upgrade'];
      if (typeof outHeaders.location === 'string') {
        const loc = outHeaders.location;
        if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
          outHeaders.location = `${AGY_REMOTE_MOUNT_PREFIX}${loc}`;
        }
      }
      if (cookiesToSet.length > 0) {
        const prev = outHeaders['set-cookie'];
        const prevArr = Array.isArray(prev) ? prev : prev ? [prev] : [];
        outHeaders['set-cookie'] = [...prevArr, ...cookiesToSet];
      }
      return outHeaders;
    };
    const isRewritableResponse = (hdrs: Record<string, string | string[]>) => {
      const ct = String(hdrs['content-type'] ?? '').toLowerCase();
      const isHtml = ct.includes('text/html') && !hdrs['content-encoding'];
      const isManifest = upstreamPath.split('?')[0] === '/__agy_manifest.webmanifest' && !hdrs['content-encoding'];
      return { isHtml, isManifest };
    };
    const wantsFriendlyOffline = (status: number, hdrs: Record<string, string | string[]>) => {
      const ct = String(hdrs['content-type'] ?? '').toLowerCase();
      return (
        (status === 502 || status === 503) &&
        !ct.includes('text/html') &&
        String(req.headers.accept ?? '').includes('text/html')
      );
    };
    try {
      await deps.runtime.tunnelHub.proxyHttp(target.session, {
        method: req.method || 'GET',
        path: upstreamPath,
        headers: fwdHeaders,
        body: reqBody,
        streamTo: res,
        maxBufferedBytes: MAX_AGY_BUFFERED_RESPONSE_BYTES,
        shouldStream: (status, hdrs) => {
          if (wantsFriendlyOffline(status, hdrs)) return false;
          const { isHtml, isManifest } = isRewritableResponse(hdrs);
          return !isHtml && !isManifest;
        },
        sanitizeStreamHeaders: (_status, hdrs) => {
          const outHeaders = sanitizeTunnelHeaders(hdrs);
          const ct = String(hdrs['content-type'] ?? '').toLowerCase();
          if (isStreamingContentType(ct)) {
            outHeaders['cache-control'] = 'no-cache, no-transform';
            outHeaders['x-accel-buffering'] = 'no';
            delete outHeaders['content-length'];
            res.setTimeout?.(0);
          }
          return outHeaders;
        },
        rewriteResponse: (status, hdrs, rawBody) => {
          const outHeaders = sanitizeTunnelHeaders(hdrs);
          if (wantsFriendlyOffline(status, hdrs)) {
            const errText = rawBody.toString('utf8').trim();
            const buf = Buffer.from(
              renderAgyOfflineHtml(errText || '目标电脑上的 Antigravity 桌面端端口未响应'),
              'utf8',
            );
            outHeaders['content-type'] = 'text/html; charset=utf-8';
            outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['content-encoding'];
            return { headers: outHeaders, body: buf };
          }
          const { isHtml, isManifest } = isRewritableResponse(hdrs);
          if (isHtml || isManifest) {
            const text = rawBody.toString('utf8');
            const next = isHtml
              ? rewriteAgyHtml(text, AGY_REMOTE_MOUNT_PREFIX, defaultLang, effectiveMachineId)
              : rewriteManifestJson(text, AGY_REMOTE_MOUNT_PREFIX, effectiveMachineId);
            const buf = Buffer.from(next, 'utf8');
            if (isHtml) outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-encoding'];
            void status;
            return { headers: outHeaders, body: buf };
          }
          outHeaders['content-length'] = String(rawBody.length);
          delete outHeaders['transfer-encoding'];
          return { headers: outHeaders, body: rawBody };
        },
      });
    } catch (err) {
      sendAgyOfflineResponse(req, res, err instanceof Error ? err.message : String(err), cookiesToSet);
    }
    return true;
  }

  const upstreamUrl = target.url;
  const setCookieHeader = cookiesToSet.length > 0 ? cookiesToSet : undefined;
  const up = new URL(upstreamUrl);
  const forwardHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
  forwardHeaders.host = up.host;
  if (typeof req.headers.origin === 'string') {
    forwardHeaders.origin = rewriteHeaderUrl(req.headers.origin, upstreamUrl);
  }
  if (typeof req.headers.referer === 'string') {
    forwardHeaders.referer = rewriteHeaderUrl(req.headers.referer, upstreamUrl);
  }
  if (isLikelyRewrite) {
    forwardHeaders['accept-encoding'] = 'identity';
  }
  delete forwardHeaders['authorization'];
  delete forwardHeaders['cookie'];
  delete forwardHeaders['x-forwarded-host'];
  delete forwardHeaders['x-forwarded-proto'];

  const mod = up.protocol === 'https:' ? https : http;

  await new Promise<void>((resolve) => {
    let upstreamRes: http.IncomingMessage | null = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const cleanupUpstream = () => {
      if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
      if (!proxyReq.destroyed) proxyReq.destroy();
    };
    const proxyReq = mod.request(
      {
        hostname: up.hostname,
        port: up.port || (up.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: forwardHeaders,
      },
      (proxyRes) => {
        upstreamRes = proxyRes;
        const ct = String(proxyRes.headers['content-type'] ?? '').toLowerCase();
        const outHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
        delete outHeaders['content-security-policy'];
        delete outHeaders['content-security-policy-report-only'];
        delete outHeaders['x-frame-options'];
        delete outHeaders['strict-transport-security'];

        if (typeof outHeaders.location === 'string') {
          const loc = outHeaders.location;
          if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
            outHeaders.location = `${AGY_REMOTE_MOUNT_PREFIX}${loc}`;
          }
        }
        if (setCookieHeader) {
          const prev = outHeaders['set-cookie'];
          const prevArr = Array.isArray(prev) ? prev : prev ? [prev] : [];
          outHeaders['set-cookie'] = [...prevArr, ...setCookieHeader];
        }

        const isHtml = ct.includes('text/html') && !proxyRes.headers['content-encoding'];
        const isManifest =
          upstreamPath.split('?')[0] === '/__agy_manifest.webmanifest' &&
          !proxyRes.headers['content-encoding'];

        if (
          (proxyRes.statusCode === 502 || proxyRes.statusCode === 503) &&
          !ct.includes('text/html') &&
          wantsAgyHtmlResponse(req)
        ) {
          const errChunks: Buffer[] = [];
          let errLen = 0;
          proxyRes.on('data', (c: Buffer) => {
            if (errLen < 4096) {
              const slice = c.subarray(0, 4096 - errLen);
              errChunks.push(slice);
              errLen += slice.length;
            }
          });
          proxyRes.on('end', () => {
            if (settled) return;
            const errText = Buffer.concat(errChunks).toString('utf8').trim();
            sendAgyOfflineResponse(
              req,
              res,
              errText || '目标电脑上的 Antigravity 桌面端端口未响应',
              setCookieHeader,
            );
            finish();
          });
          proxyRes.on('error', (err) => {
            if (settled) return;
            sendAgyOfflineResponse(req, res, err.message || 'agy-remote upstream error', setCookieHeader);
            finish();
          });
          return;
        }

        if (isHtml || isManifest) {
          const failTooLarge = () => {
            if (settled) return;
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(JSON.stringify({ ok: false, error: 'Upstream buffered response too large' }));
            } else if (!res.writableEnded) {
              res.end();
            }
            finish();
            cleanupUpstream();
          };
          const declaredLen = Number(proxyRes.headers['content-length'] ?? '0');
          if (Number.isFinite(declaredLen) && declaredLen > MAX_AGY_BUFFERED_RESPONSE_BYTES) {
            failTooLarge();
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          proxyRes.on('data', (c: Buffer) => {
            if (settled) return;
            totalBytes += c.length;
            if (totalBytes > MAX_AGY_BUFFERED_RESPONSE_BYTES) {
              chunks.length = 0;
              failTooLarge();
              return;
            }
            chunks.push(c);
          });
          proxyRes.on('end', () => {
            if (settled) return;
            const rawText = Buffer.concat(chunks).toString('utf8');
            const rewritten = isHtml
              ? rewriteAgyHtml(rawText, AGY_REMOTE_MOUNT_PREFIX, defaultLang, effectiveMachineId)
              : rewriteManifestJson(rawText, AGY_REMOTE_MOUNT_PREFIX, effectiveMachineId);
            const buf = Buffer.from(rewritten, 'utf8');
            if (isHtml) outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-encoding'];
            if (!res.headersSent) {
              res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
            }
            res.end(buf);
            finish();
          });
          proxyRes.on('error', (err) => {
            if (settled) return;
            sendAgyOfflineResponse(req, res, err.message || 'agy-remote upstream error', setCookieHeader);
            finish();
            cleanupUpstream();
          });
          return;
        }

        const isStream = isStreamingContentType(ct);
        if (isStream) {
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          proxyReq.setTimeout(0);
          res.setTimeout?.(0);
        }
        delete outHeaders['content-length'];
        if (proxyRes.headers['content-length'] && !isStream) {
          outHeaders['content-length'] = proxyRes.headers['content-length'];
        }
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
          if (isStream) res.flushHeaders?.();
        }
        proxyRes.pipe(res);
        proxyRes.on('end', finish);
        proxyRes.on('close', finish);
        proxyRes.on('error', (err) => {
          cleanupUpstream();
          if (!res.writableEnded) res.destroy(err);
          finish();
        });
      },
    );

    const upstreamTimeoutMs = Math.max(50, deps.upstreamTimeoutMs ?? AGY_HTTP_UPSTREAM_TIMEOUT_MS);
    proxyReq.setTimeout(upstreamTimeoutMs, () => {
      if (settled) return;
      invalidateAgyUpstreamCache();
      sendAgyOfflineResponse(req, res, 'agy-remote upstream request timeout', setCookieHeader);
      finish();
      cleanupUpstream();
    });

    proxyReq.on('error', (err) => {
      invalidateAgyUpstreamCache();
      cleanupUpstream();
      if (!settled) {
        if (!res.headersSent) {
          sendAgyOfflineResponse(req, res, err.message, setCookieHeader);
        } else if (!res.writableEnded) {
          res.destroy(err);
        }
      }
      finish();
    });
    res.on('close', () => {
      if (!res.writableEnded) cleanupUpstream();
      finish();
    });
    res.on('error', () => {
      cleanupUpstream();
      finish();
    });
    req.on('error', () => {
      cleanupUpstream();
      finish();
    });

    req.pipe(proxyReq);
  });

  return true;
}
