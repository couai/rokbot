import type { IncomingMessage, ServerResponse } from 'node:http';
import { getPluginEngine } from '../../plugins/engine.js';
import { handlePluginRoutes } from '../../plugins/routes.js';
import { badRequest, forbidden, HttpError, isSameRequestOrigin, notFound, resolveAllowedCorsOrigin, resolveForwardedProto, sendJson } from '../../util/http.js';
import { handleAdminApi } from '../admin-routes.js';
import { handlePublicFederationIncoming } from '../federation.js';
import { handlePublicMigrationInbox } from '../migrate.js';
import { HOST_BOOT_ID, HOST_VERSION } from '../rpc.js';
import { handleAuthRoutes, optionalDeviceAuthAsync } from './auth.js';
import type { HttpContext, HttpServices, RequestContext } from './context.js';
import { handleDeviceRoutes } from './device-routes.js';
import { handleInviteRoutes } from './invites.js';
import {
  serveAvatar,
  serveStreamTicket,
  serveTicketedMedia,
  serveVoiceMemoStream,
  verifyMemoStreamTicket,
} from './media.js';
import { handleOAuthCallback } from './oauth-callback.js';
import { handlePublicShares } from './shared-content.js';
import { handleAdminUi, resolveWebDistDir, serveWebUi } from './static-assets.js';
import { handleInboundWebhook } from './webhooks.js';

const CORS_COMMON_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Range, If-Range, Last-Event-ID, x-rokbot-foreground, x-rokbot-client, x-rokbot-admin-password, x-sand-slim-avatars, x-rokbot-web, x-rokbot-csrf, Mcp-Session-Id, MCP-Protocol-Version, X-RokBot-MCP-Token',
  'Access-Control-Expose-Headers':
    'Accept-Ranges, Content-Range, Content-Length, Content-Disposition, Content-Type, x-rokbot-speedtest-bytes, x-rokbot-route, Mcp-Session-Id',
};

const CORS_COMMON_HEADER_ENTRIES = Object.entries(CORS_COMMON_HEADERS);

function sanitizeHostHeader(rawHost: string | undefined, fallbackPort: number): string {
  if (typeof rawHost !== 'string') return `127.0.0.1:${fallbackPort}`;
  const trimmed = rawHost.trim();
  if (!trimmed) return `127.0.0.1:${fallbackPort}`;
  if (/[\s/\\?#@]/.test(trimmed)) {
    throw badRequest('invalid request URL or Host header');
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw badRequest('invalid request URL or Host header');
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw badRequest('invalid request URL or Host header');
  }
  return trimmed;
}

function getOrigin(req: IncomingMessage, port: number): string {
  const proto: 'http' | 'https' =
    resolveForwardedProto(req) ??
    ((req.socket as { encrypted?: boolean } | undefined)?.encrypted ? 'https' : 'http');
  const host = sanitizeHostHeader(req.headers.host, port);
  return `${proto}://${host}`;
}

function applyCors(services: HttpServices, req: IncomingMessage, res: ServerResponse): void {
  const rawOrigin = req.headers.origin;
  const hasOrigin = typeof rawOrigin === 'string' && rawOrigin.trim().length > 0;
  const sameOrigin = hasOrigin && isSameRequestOrigin(req);
  const rawPath = (req.url || '/').split('?')[0] || '/';
  const isPluginProxyRoute = rawPath === '/plugins' || rawPath.startsWith('/plugins/');

  let allowedOrigin: string | null = null;
  if (hasOrigin && (!isPluginProxyRoute || sameOrigin)) {
    allowedOrigin = resolveAllowedCorsOrigin(req);
    if (!allowedOrigin) {
      const globalSettings = services.db.getJsonScope<Record<string, unknown>>('global', {});
      const extraAllowlist = Array.isArray(globalSettings.corsAllowedOrigins)
        ? globalSettings.corsAllowedOrigins.filter((x): x is string => typeof x === 'string')
        : [];
      if (extraAllowlist.length > 0) {
        allowedOrigin = resolveAllowedCorsOrigin(req, extraAllowlist);
      }
    }
  }

  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else if (hasOrigin) {
    res.setHeader('Vary', 'Origin');
  }
  for (const [k, v] of CORS_COMMON_HEADER_ENTRIES) {
    res.setHeader(k, v);
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!req.url?.startsWith('/canvas/')) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
}

export async function handleRequest(http: HttpContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { services, fetchImpl } = http;
  applyCors(services, req, res);
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const origin = getOrigin(req, services.port);
    const publicOrigin = process.env.ROKBOT_PUBLIC_URL?.trim().replace(/\/+$/, '') || origin;
    let url: URL;
    try {
      url = new URL(req.url || '/', origin);
    } catch {
      throw badRequest('invalid request URL or Host header');
    }
    const pathname = url.pathname;
    const ctx: RequestContext = { ...http, req, res, url, method, publicOrigin };

    if ((pathname === '/health' || pathname === '/healthz') && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        initialized: services.auth.isInitialized(),
        version: HOST_VERSION.replace(/-native$/i, ''),
        fullVersion: HOST_VERSION,
        bootId: HOST_BOOT_ID,
      });
      return;
    }

    if (pathname === '/' && method === 'GET') {
      res.writeHead(302, { Location: services.auth.isInitialized() ? '/web/' : '/admin/' });
      res.end();
      return;
    }

    if (handleAdminUi(ctx)) return;
    if (pathname.startsWith('/admin/api/')) {
      const handled = await handleAdminApi(req, res, url, {
        db: services.db,
        auth: services.auth,
        bus: services.bus,
        router: services.router,
        kernel: services.kernel,
        acpRegistry: services.kernel.acpRegistry,
        modelOAuth: services.modelOAuth,
        oauthQuota: services.oauthQuota,
        providerPlugins: services.providerPlugins,
        magpiePlugins: services.magpiePlugins,
        hotReloadConfig: (scope, changedAgentId) => services.hotReloadConfig(scope, changedAgentId),
        boxManager: services.boxManager,
        scheduler: services.scheduler,
        connectors: services.connectors,
        oauth: services.oauth,
        composio: services.composio,
        cuaRelay: services.cuaRelay,
        updates: services.updates,
        requestHostRestart: () => services.requestHostRestart(),
        canRestartHost: () => services.canRestartHost(),
        boxUpdater: services.boxUpdater,
        tailcat: services.tailcat,
        bootId: HOST_BOOT_ID,
        attachments: services.attachments,
        origin: publicOrigin,
        webDistDir: resolveWebDistDir(ctx),
        fetchImpl,
      });
      if (!handled) throw notFound('unknown admin endpoint');
      return;
    }

    // Connect and web session endpoints must run before the SPA fallback.
    if (pathname.startsWith('/connect/') || pathname.startsWith('/web/api/')) {
      if (await handleAuthRoutes(ctx)) return;
    }

    if (pathname === '/web' && (method === 'GET' || method === 'HEAD')) {
      res.writeHead(302, { Location: `/web/${url.search}`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (pathname.startsWith('/web/') && (method === 'GET' || method === 'HEAD')) {
      await serveWebUi(ctx);
      return;
    }

    if (pathname === '/api/federation/incoming' && method === 'POST') {
      await handlePublicFederationIncoming(req, res, services.db);
      return;
    }

    if (pathname === '/oauth/callback' && method === 'GET') {
      await handleOAuthCallback(ctx);
      return;
    }

    if (pathname.startsWith('/api/public/invites/') || pathname.startsWith('/invite/')) {
      if (await handleInviteRoutes(ctx)) return;
    }

    const migInboxMatch = /^\/api\/migrate\/inbox\/([^/]+)$/.exec(pathname);
    if (migInboxMatch && (method === 'GET' || method === 'POST')) {
      await handlePublicMigrationInbox(req, res, decodeURIComponent(migInboxMatch[1]!), services.db);
      return;
    }

    if (handlePublicShares(ctx)) return;

    const hookMatch =
      /^\/webhooks\/trigger\/([^/]+)$/.exec(pathname) ??
      /^\/hooks\/v1\/([^/]+)$/.exec(pathname) ??
      /^\/automations\/webhook\/([^/]+)$/.exec(pathname);
    if (hookMatch && method === 'POST') {
      await handleInboundWebhook(ctx, decodeURIComponent(hookMatch[1]!));
      return;
    }

    if (pathname.replace(/^\/+/, '/').startsWith('/vnc/')) {
      await services.vnc.handleHttp(req, res, url);
      return;
    }

    if (pathname === '/mcp' || pathname === '/mcp/') {
      await services.mcp.handleMcpHttp(req, res, url);
      return;
    }

    // Plugin proxies and UI routes can accept a ticket in place of device auth.
    if (pathname.startsWith('/plugins/')) {
      const optionalAuth = await optionalDeviceAuthAsync(services.auth, req);
      const handledProxy = await services.pluginProxyRegistry.handleHttp(req, res, url, {
        db: services.db,
        engine: getPluginEngine(services.db, { bus: services.bus }),
        bus: services.bus,
        runtime: services.agyRuntime,
        workbenchRuntime: services.workbenchRuntime,
        optionalAuth,
      });
      if (handledProxy) return;
    }

    if (pathname.startsWith('/plugin-ui/')) {
      const optionalAuth = await optionalDeviceAuthAsync(services.auth, req);
      const handledPluginUi = await handlePluginRoutes(req, res, url, optionalAuth, {
        db: services.db,
        bus: services.bus,
        cuaRelay: services.cuaRelay,
        auth: services.auth,
        agyRuntime: services.agyRuntime,
        workbenchRuntime: services.workbenchRuntime,
      });
      if (handledPluginUi) return;
    }

    const avatarMatch = /^\/avatars\/([^/]+)$/.exec(pathname);
    if (avatarMatch && (method === 'GET' || method === 'HEAD')) {
      await serveAvatar(ctx, avatarMatch[1]!);
      return;
    }

    if (pathname === '/local/attachments/stream' && (method === 'GET' || method === 'HEAD')) {
      const streamTicket = url.searchParams.get('ticket');
      if (streamTicket) {
        await serveTicketedMedia(ctx, streamTicket);
        return;
      }
    }

    if (pathname === '/local/voice/memo/stream' && (method === 'GET' || method === 'HEAD')) {
      const memoTicket = url.searchParams.get('ticket');
      if (memoTicket) {
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          throw forbidden('cross-site media access forbidden');
        }
        const agentId = url.searchParams.get('agentId') ?? '';
        const entryId = url.searchParams.get('entryId') ?? '';
        const expStr = url.searchParams.get('exp') ?? '0';
        if (!verifyMemoStreamTicket(services.db, agentId, entryId, expStr, memoTicket)) {
          throw forbidden('invalid or expired voice memo stream ticket');
        }
        await serveVoiceMemoStream(req, res, {
          agentId,
          entryId,
          kernel: services.kernel,
          db: services.db,
          attachments: services.attachments,
        });
        return;
      }
    }

    if (
      (pathname === '/local/audio/speech/stream' || pathname === '/local/voice/replay/stream') &&
      (method === 'GET' || method === 'HEAD')
    ) {
      const streamTicket = url.searchParams.get('ticket');
      if (streamTicket) {
        await serveStreamTicket(req, res, services.voice, streamTicket);
        return;
      }
    }

    // All remaining routes, including unticketed media, require a device session.
    const auth = await services.auth.authenticateDeviceRequestAsync(req);
    await handleDeviceRoutes(ctx, auth);
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, err.body ?? { error: err.message }, err.headers);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  }
}
