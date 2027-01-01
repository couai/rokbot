import http from 'node:http';
import type { FetchLike } from '../../kernel/providers/types.js';
import { getPluginEngine } from '../../plugins/engine.js';
import { sendJson, validateSameOriginCookieRequest } from '../../util/http.js';
import { RateLimiter } from '../../util/rate-limit.js';
import { normalizeVncUpgradeUrl } from '../vnc.js';
import { optionalDeviceAuthAsync } from './auth.js';
import type { HttpContext, HttpServices } from './context.js';
import { handleRequest } from './routes.js';

export function createHostHttpServer(services: HttpServices, webDistDir: string, fetchImpl?: FetchLike): http.Server {
  const ctx: HttpContext = { services, webDistDir, fetchImpl, rateLimiter: new RateLimiter() };
  const server = http.createServer((req, res) => {
    void handleRequest(ctx, req, res).catch((err) => {
      if (!res.headersSent) {
        try {
          sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
        } catch {
          res.end();
        }
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(normalizeVncUpgradeUrl(req.url), `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const normPath = url.pathname.replace(/^\/+/, '/');
    if (normPath === '/local/voice/realtime') {
      services.voice.handleUpgrade(req, socket, head);
      return;
    }
    if (normPath.startsWith('/vnc/')) {
      services.vnc.handleUpgrade(req, socket, head, url);
      return;
    }
    const agyTunnel = normPath === '/local/plugins/agy-remote/tunnel';
    if (
      agyTunnel ||
      normPath === '/local/plugins/coding-workbench/tunnel' ||
      normPath === '/local/plugins/coding-workbench/proxy-tunnel'
    ) {
      void optionalDeviceAuthAsync(services.auth, req)
        .then((authCtx) => {
          if (!authCtx) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
          const csrfErr = validateSameOriginCookieRequest(req, { isBearerAuth: authCtx.via === 'bearer' });
          if (csrfErr) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
          const runtime = agyTunnel ? services.agyRuntime : services.workbenchRuntime;
          runtime.tunnelHub.handleDesktopUpgrade(req, socket, head, url, authCtx);
        })
        .catch(() => {
          try {
            socket.destroy();
          } catch {
            // ignore
          }
        });
      return;
    }
    if (normPath.startsWith('/plugins/')) {
      void services.pluginProxyRegistry
        .handleUpgrade(req, socket, head, url, {
          db: services.db,
          engine: getPluginEngine(services.db, { bus: services.bus }),
          bus: services.bus,
          runtime: services.agyRuntime,
          workbenchRuntime: services.workbenchRuntime,
          authenticate: (r) => optionalDeviceAuthAsync(services.auth, r),
        })
        .then((handled) => {
          if (!handled) {
            socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
            socket.destroy();
          }
        })
        .catch(() => {
          try {
            socket.destroy();
          } catch {
            // ignore
          }
        });
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  return server;
}
