import type { LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import type { BoxManager, VncTargetResult } from '../../box/client.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import { bridgeWebSocketRfbAuth } from '../rfb-ws-auth.js';
import { resolveSafeVncTarget, VncTargetBlockedError } from './http.js';

export const DEFAULT_VNC_UPSTREAM_TIMEOUT_MS = 15_000;

export function proxyVncWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  boxManager: Pick<BoxManager, 'registerVncViewer' | 'unregisterVncViewer'>,
  valid: NonNullable<ReturnType<BoxManager['validateVncTicket']>>,
  vncTarget: VncTargetResult,
  opts?: { connectTimeoutMs?: number; lookupFn?: DnsLookupFn },
): void {
  if (socket.destroyed) {
    return;
  }
  if (vncTarget.isDisabled || !vncTarget.origin) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(vncTarget.origin);
  } catch {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const connectTimeoutMs =
    typeof opts?.connectTimeoutMs === 'number' && opts.connectTimeoutMs > 0
      ? opts.connectTimeoutMs
      : DEFAULT_VNC_UPSTREAM_TIMEOUT_MS;
  let settled = false;
  let upstreamReq: http.ClientRequest | null = null;

  const detachPreUpgrade = (): void => {
    socket.off('close', onPreUpgradeClientClose);
    socket.off('error', onPreUpgradeClientError);
    upstreamReq?.setTimeout(0);
  };

  const closeClientSocket = (statusLine?: string): void => {
    if (!socket.destroyed) {
      if (statusLine && socket.writable) {
        try {
          socket.write(`${statusLine}\r\nConnection: close\r\n\r\n`);
        } catch {
          // ignore write failures on closing socket
        }
      }
      socket.destroy();
    }
  };

  const onPreUpgradeClientClose = (): void => {
    if (settled) return;
    settled = true;
    detachPreUpgrade();
    upstreamReq?.destroy();
  };

  const onPreUpgradeClientError = (): void => {
    if (settled) return;
    settled = true;
    detachPreUpgrade();
    upstreamReq?.destroy();
    closeClientSocket();
  };

  socket.once('close', onPreUpgradeClientClose);
  socket.once('error', onPreUpgradeClientError);

  void (async () => {
    let pinnedAddresses: LookupAddress[] = [];
    try {
      const checked = await resolveSafeVncTarget(
        targetUrl.toString(),
        boxManager,
        vncTarget,
        opts?.lookupFn,
      );
      targetUrl = checked.url;
      pinnedAddresses = checked.addresses;
    } catch (err) {
      if (settled) return;
      settled = true;
      detachPreUpgrade();
      const status = err instanceof VncTargetBlockedError && err.kind === 'ssrf'
        ? 'HTTP/1.1 403 Forbidden'
        : 'HTTP/1.1 502 Bad Gateway';
      closeClientSocket(status);
      return;
    }

    if (settled || socket.destroyed) {
      detachPreUpgrade();
      return;
    }

    const port = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
    const tokenParam = valid.token;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath =
      valid.slot === 'desktop'
        ? `${basePath}/websockify`
        : `${basePath}/websockify${tokenParam ? `?token=${encodeURIComponent(tokenParam)}` : ''}`;

    const upstreamHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lk = k.toLowerCase();
      if (lk === 'host' || lk === 'origin' || lk === 'cookie') continue;
      upstreamHeaders[k] = v;
    }
    upstreamHeaders.host = targetUrl.host;
    upstreamHeaders.origin = targetUrl.origin;
    if (vncTarget.edgeCookie) upstreamHeaders.cookie = vncTarget.edgeCookie;
    if (vncTarget.token) upstreamHeaders.authorization = `Bearer ${vncTarget.token}`;

    const requester = targetUrl.protocol === 'https:' ? https : http;
    upstreamReq = requester.request({
      host: targetUrl.hostname,
      port,
      path: upstreamPath,
      method: 'GET',
      headers: upstreamHeaders,
      ...(pinnedAddresses.length > 0
        ? {
            lookup: (_host, options, cb) => {
              if (options.all) cb(null, pinnedAddresses);
              else cb(null, pinnedAddresses[0]!.address, pinnedAddresses[0]!.family);
            },
          }
        : {}),
    });

    upstreamReq.setTimeout(connectTimeoutMs, () => {
      if (settled) return;
      settled = true;
      detachPreUpgrade();
      upstreamReq?.destroy(new Error('upstream VNC upgrade timeout'));
      closeClientSocket('HTTP/1.1 504 Gateway Timeout');
    });

    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      if (settled || socket.destroyed) {
        detachPreUpgrade();
        upstreamSocket.destroy();
        upstreamReq?.destroy();
        return;
      }
      settled = true;
      detachPreUpgrade();
      // Clear the pre-upgrade connect timeout on the detached socket as well.
      upstreamSocket.setTimeout(0);

      const headers = [
        `HTTP/1.1 101 Switching Protocols`,
        ...Object.entries(upstreamRes.headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`),
        '',
        '',
      ].join('\r\n');
      socket.write(headers);
      const viewerId = `${valid.agentId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      boxManager.registerVncViewer({
        id: viewerId,
        agentId: valid.agentId,
        slot: valid.slot,
        ...(valid.userId ? { userId: valid.userId } : {}),
        ...(valid.deviceId ? { deviceId: valid.deviceId } : {}),
        connectedAtMs: Date.now(),
        remoteAddr: req.socket.remoteAddress,
      });
      let viewerCleaned = false;
      const cleanupViewer = (): void => {
        if (viewerCleaned) return;
        viewerCleaned = true;
        boxManager.unregisterVncViewer(viewerId);
      };
      socket.on('close', () => {
        cleanupViewer();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      });
      upstreamSocket.on('close', () => {
        cleanupViewer();
        if (!socket.destroyed) socket.destroy();
      });
      socket.on('error', () => {
        cleanupViewer();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      });
      upstreamSocket.on('error', () => {
        cleanupViewer();
        if (!socket.destroyed) socket.destroy();
      });
      if (vncTarget.isHost && vncTarget.vncPassword) {
        void bridgeWebSocketRfbAuth({
          clientSocket: socket,
          clientHead: head,
          upstreamSocket,
          upstreamHead,
          username: vncTarget.vncUsername,
          password: vncTarget.vncPassword,
          onError: (msg) => {
            console.warn(`[rokbot-vnc] Host auto-auth failed: ${msg}`);
          },
        });
      } else {
        if (upstreamHead.length > 0) socket.write(upstreamHead);
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
      }
    });

    upstreamReq.on('response', (upstreamRes) => {
      if (settled) {
        upstreamRes.resume();
        return;
      }
      settled = true;
      detachPreUpgrade();
      upstreamRes.resume();
      closeClientSocket(`HTTP/1.1 ${upstreamRes.statusCode ?? 502} Bad Gateway`);
    });

    upstreamReq.on('error', () => {
      if (settled) return;
      settled = true;
      detachPreUpgrade();
      closeClientSocket('HTTP/1.1 502 Bad Gateway');
    });

    upstreamReq.end();
  })();
}
