import crypto from 'node:crypto';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

export interface VoiceWsProxyTarget {
  primaryUrl: string;
  fallbackUrl?: string;
}

interface StoredTicket extends VoiceWsProxyTarget {
  expiresAtMs: number;
}

const TICKET_TTL_MS = 60_000;
const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;

/**
 * Loopback-only (127.0.0.1) WebSocket Upgrade relay for desktop voice calls.
 *
 * Why this exists:
 * - Production Hosts reject Electron's `Origin: rokbot-app://app` with 403 Forbidden.
 * - Rewriting `Origin` to the upstream HTTP origin satisfies same-host CORS/WS checks.
 * - When Tailcat is preferred, the relay tries Tailcat first and automatically falls
 *   back to the direct gateway URL if Tailcat fails or returns a non-101 status.
 */
export class VoiceWsProxy {
  private server: http.Server | null = null;
  private pendingServer: http.Server | null = null;
  private startPromise: Promise<number> | null = null;
  private startReject: ((err: Error) => void) | null = null;
  private port = 0;
  private sessionGen = 0;
  private lifecycleGen = 0;
  private disposed = false;
  private readonly tickets = new Map<string, StoredTicket>();
  private readonly activeSockets = new Set<Duplex>();

  private trackSocket(sock: Duplex): void {
    this.activeSockets.add(sock);
    sock.once('close', () => {
      this.activeSockets.delete(sock);
    });
  }

  private async ensureListening(): Promise<number> {
    if (this.disposed) {
      throw new Error('VoiceWsProxy closed');
    }
    if (this.server && this.port > 0) {
      return this.port;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const gen = this.lifecycleGen;
    this.startPromise = new Promise<number>((resolve, reject) => {
      let settled = false;
      const settleResolve = (port: number) => {
        if (settled) return;
        settled = true;
        resolve(port);
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      this.startReject = settleReject;

      const srv = http.createServer((_req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('WebSocket upgrade required');
      });
      this.pendingServer = srv;

      srv.on('upgrade', (req, socket, head) => {
        this.handleUpgrade(req, socket, head);
      });

      srv.on('error', (err) => {
        if (this.pendingServer === srv) {
          this.pendingServer = null;
        }
        if (this.lifecycleGen === gen) {
          this.startPromise = null;
          this.startReject = null;
        }
        settleReject(err instanceof Error ? err : new Error(String(err)));
      });

      srv.listen(0, '127.0.0.1', () => {
        if (this.disposed || this.lifecycleGen !== gen) {
          if (this.pendingServer === srv) {
            this.pendingServer = null;
          }
          if (this.lifecycleGen === gen) {
            this.startPromise = null;
            this.startReject = null;
          }
          try {
            srv.closeAllConnections?.();
            srv.close();
          } catch {
            // ignore
          }
          settleReject(new Error('VoiceWsProxy closed'));
          return;
        }
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          if (this.pendingServer === srv) {
            this.pendingServer = null;
          }
          this.startPromise = null;
          this.startReject = null;
          srv.close();
          settleReject(new Error('Failed to bind loopback voice WebSocket proxy'));
          return;
        }
        this.pendingServer = null;
        this.server = srv;
        this.port = addr.port;
        this.startPromise = null;
        this.startReject = null;
        settleResolve(this.port);
      });
    });

    return this.startPromise;
  }

  private purgeExpired(now: number): void {
    for (const [key, entry] of this.tickets.entries()) {
      if (entry.expiresAtMs <= now) {
        this.tickets.delete(key);
      }
    }
  }

  async registerTarget(target: VoiceWsProxyTarget): Promise<string> {
    const gen = this.sessionGen;
    const port = await this.ensureListening();
    if (this.disposed || gen !== this.sessionGen) {
      throw new Error('VoiceWsProxy closed or reset during registration');
    }
    const now = Date.now();
    this.purgeExpired(now);
    const ticket = crypto.randomBytes(24).toString('hex');
    this.tickets.set(ticket, {
      primaryUrl: target.primaryUrl,
      ...(target.fallbackUrl ? { fallbackUrl: target.fallbackUrl } : {}),
      expiresAtMs: now + TICKET_TTL_MS,
    });
    return `ws://127.0.0.1:${port}/voice-proxy/${ticket}`;
  }

  private attemptUpstream(
    rawUrl: string,
    clientHeaders: IncomingMessage['headers'],
  ): Promise<{
    res: http.IncomingMessage;
    upstreamSocket: Duplex;
    upstreamHead: Buffer;
  }> {
    return new Promise((resolve, reject) => {
      let target: URL;
      try {
        target = new URL(rawUrl);
      } catch {
        reject({ statusCode: 400, statusMessage: 'Invalid upstream URL' });
        return;
      }

      const isSecure = target.protocol === 'wss:' || target.protocol === 'https:';
      const httpProto = isSecure ? 'https:' : 'http:';
      const mod = isSecure ? https : http;
      const defaultPort = isSecure ? 443 : 80;
      const port = target.port ? Number(target.port) : defaultPort;
      const upstreamOrigin = `${httpProto}//${target.host}`;

      const reqHeaders: Record<string, string> = {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        Host: target.host,
        Origin: upstreamOrigin,
      };
      const wsKey = clientHeaders['sec-websocket-key'];
      if (typeof wsKey === 'string' && wsKey.trim()) {
        reqHeaders['Sec-WebSocket-Key'] = wsKey.trim();
      }
      const wsVer = clientHeaders['sec-websocket-version'];
      reqHeaders['Sec-WebSocket-Version'] =
        typeof wsVer === 'string' && wsVer.trim() ? wsVer.trim() : '13';
      const wsProto = clientHeaders['sec-websocket-protocol'];
      if (typeof wsProto === 'string' && wsProto.trim()) {
        reqHeaders['Sec-WebSocket-Protocol'] = wsProto.trim();
      }

      let settled = false;
      const finishReject = (info: { statusCode: number; statusMessage: string }) => {
        if (settled) return;
        settled = true;
        reject(info);
      };

      const req = mod.request({
        hostname: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: reqHeaders,
      });

      const timer = setTimeout(() => {
        req.destroy(new Error('Upstream WebSocket connect timeout'));
        finishReject({ statusCode: 504, statusMessage: 'Gateway Timeout' });
      }, UPSTREAM_CONNECT_TIMEOUT_MS);

      req.once('upgrade', (res, upstreamSocket, upstreamHead) => {
        clearTimeout(timer);
        if (settled) {
          upstreamSocket.destroy();
          return;
        }
        settled = true;
        resolve({ res, upstreamSocket, upstreamHead });
      });

      req.once('response', (res) => {
        clearTimeout(timer);
        const statusCode = res.statusCode ?? 502;
        const statusMessage = res.statusMessage || 'Bad Gateway';
        res.resume();
        finishReject({ statusCode, statusMessage });
      });

      req.once('error', (err) => {
        clearTimeout(timer);
        finishReject({
          statusCode: 502,
          statusMessage: err instanceof Error ? err.message.replace(/[\r\n]+/g, ' ').slice(0, 80) : 'Bad Gateway',
        });
      });

      req.end();
    });
  }

  private handleUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    const rawPath = (req.url ?? '').split('?', 1)[0] ?? '';
    const match = /^\/voice-proxy\/([a-f0-9]{32,128})$/.exec(rawPath);
    if (!match?.[1]) {
      clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const ticket = match[1];
    this.purgeExpired(Date.now());
    const stored = this.tickets.get(ticket);
    if (!stored) {
      clientSocket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    this.tickets.delete(ticket);
    const gen = this.sessionGen;
    this.trackSocket(clientSocket);

    const candidates = [stored.primaryUrl];
    if (stored.fallbackUrl && stored.fallbackUrl !== stored.primaryUrl) {
      candidates.push(stored.fallbackUrl);
    }

    void (async () => {
      let lastErr: { statusCode: number; statusMessage: string } = {
        statusCode: 502,
        statusMessage: 'Bad Gateway',
      };
      for (const candidate of candidates) {
        if (clientSocket.destroyed || gen !== this.sessionGen) return;
        try {
          const { res, upstreamSocket, upstreamHead } = await this.attemptUpstream(
            candidate,
            req.headers,
          );
          if (clientSocket.destroyed || gen !== this.sessionGen) {
            upstreamSocket.destroy();
            return;
          }
          this.trackSocket(upstreamSocket);

          const lines: string[] = [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
          ];
          const accept = res.headers['sec-websocket-accept'];
          if (typeof accept === 'string' && accept.trim()) {
            lines.push(`Sec-WebSocket-Accept: ${accept.trim()}`);
          }
          const proto = res.headers['sec-websocket-protocol'];
          if (typeof proto === 'string' && proto.trim()) {
            lines.push(`Sec-WebSocket-Protocol: ${proto.trim()}`);
          }
          clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);

          if (head.length > 0) {
            upstreamSocket.write(head);
          }
          if (upstreamHead.length > 0) {
            clientSocket.write(upstreamHead);
          }

          const teardown = () => {
            if (!clientSocket.destroyed) clientSocket.destroy();
            if (!upstreamSocket.destroyed) upstreamSocket.destroy();
          };
          clientSocket.once('error', teardown);
          upstreamSocket.once('error', teardown);
          clientSocket.once('close', teardown);
          upstreamSocket.once('close', teardown);

          clientSocket.pipe(upstreamSocket);
          upstreamSocket.pipe(clientSocket);
          return;
        } catch (err) {
          const e = err as { statusCode?: number; statusMessage?: string };
          lastErr = {
            statusCode: typeof e?.statusCode === 'number' ? e.statusCode : 502,
            statusMessage: typeof e?.statusMessage === 'string' && e.statusMessage.trim()
              ? e.statusMessage.replace(/[\r\n]+/g, ' ')
              : 'Bad Gateway',
          };
        }
      }

      if (!clientSocket.destroyed) {
        clientSocket.write(
          `HTTP/1.1 ${lastErr.statusCode} ${lastErr.statusMessage}\r\nConnection: close\r\n\r\n`,
        );
        clientSocket.destroy();
      }
    })();
  }

  resetForAccountSwitch(): void {
    this.sessionGen += 1;
    this.tickets.clear();
    for (const sock of [...this.activeSockets]) {
      this.activeSockets.delete(sock);
      if (!sock.destroyed) {
        sock.destroy();
      }
    }
  }

  close(): void {
    this.disposed = true;
    this.lifecycleGen += 1;
    this.resetForAccountSwitch();
    if (this.pendingServer) {
      try {
        this.pendingServer.closeAllConnections?.();
        this.pendingServer.close();
      } catch {
        // ignore
      }
      this.pendingServer = null;
    }
    if (this.server) {
      try {
        this.server.closeAllConnections?.();
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
      this.port = 0;
    }
    const rejectStart = this.startReject;
    this.startReject = null;
    this.startPromise = null;
    if (rejectStart) {
      rejectStart(new Error('VoiceWsProxy closed'));
    }
  }
}
