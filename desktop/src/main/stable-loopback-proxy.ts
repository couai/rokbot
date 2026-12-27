import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';

const DEFAULT_ALLOWED_PREFIXES = ['/plugins/', '/plugin-ui/', '/local/plugins/', '/vnc/'] as const;

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isStreamingContentType(ct: string): boolean {
  const lower = ct.toLowerCase();
  return (
    lower.includes('text/event-stream') ||
    lower.includes('application/connect+') ||
    lower.includes('application/grpc') ||
    lower.includes('application/x-ndjson')
  );
}

function rewriteSetCookieForLoopback(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...headers };
  const rawSetCookie = headers['set-cookie'];
  if (!rawSetCookie) return out;
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
  out['set-cookie'] = list.map((cookie) =>
    cookie.replace(/;\s*Domain=([^;]*)/gi, (_m, rawDomain: string) => {
      const dom = rawDomain.trim().replace(/^\./, '').toLowerCase();
      return dom === '127.0.0.1' || dom === 'localhost' ? `; Domain=${rawDomain.trim()}` : '';
    }),
  );
  return out;
}

export interface StableLoopbackProxyOptions {
  preferredPort?: number;
  resolveUpstream: () => Promise<string | null>;
  allowedPathPrefixes?: readonly string[];
}

/**
 * Stable localhost reverse proxy fronting Tailcat / Host plugin UI routes on a fixed
 * loopback port (falling back to port 0 on EADDRINUSE) so external browser tabs and
 * iframe origins survive Tailcat reconnects and port changes.
 */
export class StableLoopbackProxy {
  private readonly preferredPort: number;
  private readonly resolveUpstream: () => Promise<string | null>;
  private readonly allowedPathPrefixes: readonly string[];
  private server: http.Server | null = null;
  private actualPort = 0;
  private readonly activeSockets = new Set<Duplex>();

  constructor(opts: StableLoopbackProxyOptions) {
    this.preferredPort = opts.preferredPort ?? 0;
    this.resolveUpstream = opts.resolveUpstream;
    this.allowedPathPrefixes = opts.allowedPathPrefixes ?? DEFAULT_ALLOWED_PREFIXES;
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string | null {
    if (!this.server || this.actualPort <= 0) return null;
    return `http://127.0.0.1:${this.actualPort}`;
  }

  private isAllowedPath(rawUrl: string): boolean {
    const pathname = rawUrl.split('?')[0] || '/';
    if (pathname === '/plugins/agy-remote' || pathname === '/plugins/coding-workbench') return true;
    return this.allowedPathPrefixes.some((prefix) => pathname.startsWith(prefix));
  }

  private listenOnce(server: http.Server, port: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const onErr = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onErr);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      };
      server.once('error', onErr);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  async start(): Promise<string> {
    if (this.url) return this.url;
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    server.requestTimeout = 0;
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
    let boundPort: number;
    try {
      boundPort = await this.listenOnce(server, this.preferredPort);
    } catch (err) {
      if (this.preferredPort > 0 && (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
        boundPort = await this.listenOnce(server, 0);
      } else {
        throw err;
      }
    }
    this.server = server;
    this.actualPort = boundPort;
    return this.url!;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.actualPort = 0;
    if (!srv) return;
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();
    await new Promise<void>((resolve) => {
      try {
        srv.closeAllConnections?.();
      } catch {
        // ignore
      }
      srv.close(() => resolve());
      const t = setTimeout(resolve, 1_500);
      t.unref?.();
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url || '/';
    if (!this.isAllowedPath(rawUrl)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Path not allowed on local plugin proxy' }));
      return;
    }

    const upstreamBase = await this.resolveUpstream().catch(() => null);
    if (!upstreamBase) {
      const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
      if (wantsHtml) {
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(
          '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;text-align:center;padding:48px"><h2>等待 RokBot Host 连接…</h2><p>连接恢复后请刷新页面。</p></body>',
        );
      } else {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Upstream host unavailable' }));
      }
      return;
    }

    let up: URL;
    try {
      up = new URL(upstreamBase);
    } catch {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid upstream URL' }));
      return;
    }

    const useTls = up.protocol === 'https:';
    const mod = useTls ? https : http;
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    headers.host = up.host;

    const proxyReq = mod.request(
      {
        hostname: up.hostname,
        port: up.port || (useTls ? 443 : 80),
        method: req.method,
        path: rawUrl,
        headers,
      },
      (proxyRes) => {
        const outHeaders = rewriteSetCookieForLoopback(proxyRes.headers);
        const ct = String(proxyRes.headers['content-type'] ?? '');
        const streaming = isStreamingContentType(ct) || proxyRes.headers['content-length'] === undefined;
        if (isStreamingContentType(ct)) {
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          delete outHeaders['content-length'];
        }
        if (streaming) {
          res.setTimeout?.(0);
        }
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode ?? 200, outHeaders);
          if (streaming) res.flushHeaders?.();
        }
        proxyRes.pipe(res);
      },
    );

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      } else {
        res.end();
      }
    });

    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    req.pipe(proxyReq);
  }

  private async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const rawUrl = req.url || '/';
    if (!this.isAllowedPath(rawUrl)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const upstreamBase = await this.resolveUpstream().catch(() => null);
    if (!upstreamBase) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let up: URL;
    try {
      up = new URL(upstreamBase);
    } catch {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const useTls = up.protocol === 'https:' || up.protocol === 'wss:';
    const port = Number(up.port || (useTls ? 443 : 80));
    const loopbackUpstream = isLoopbackHostname(up.hostname);

    const onConnect = () => {
      const headers: Record<string, string | string[] | undefined> = { ...req.headers };
      headers.host = up.host;
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === 'origin') {
          if (loopbackUpstream) {
            delete headers[k];
          } else {
            headers[k] = `${useTls ? 'https:' : 'http:'}//${up.host}`;
          }
        }
      }
      let raw = `${req.method || 'GET'} ${rawUrl} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) raw += `${k}: ${item}\r\n`;
        } else {
          raw += `${k}: ${v}\r\n`;
        }
      }
      raw += '\r\n';
      backend.write(raw);
      if (head && head.length > 0) backend.write(head);
      backend.pipe(socket);
      socket.pipe(backend);
    };

    const backend = useTls
      ? tls.connect({ host: up.hostname, port, servername: up.hostname }, onConnect)
      : net.connect(port, up.hostname, onConnect);

    this.activeSockets.add(socket);
    this.activeSockets.add(backend);
    backend.on('error', () => socket.destroy());
    socket.on('error', () => backend.destroy());
    backend.on('close', () => {
      this.activeSockets.delete(backend);
      if (!socket.destroyed) socket.end();
    });
    socket.on('close', () => {
      this.activeSockets.delete(socket);
      if (!backend.destroyed) backend.end();
    });
  }
}
