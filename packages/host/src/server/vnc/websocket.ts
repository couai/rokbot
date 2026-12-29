import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { BoxManager, VncTargetResult } from '../../box/client.js';
import { bridgeWebSocketRfbAuth } from '../rfb-ws-auth.js';

export function proxyVncWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  boxManager: Pick<BoxManager, 'registerVncViewer' | 'unregisterVncViewer'>,
  valid: NonNullable<ReturnType<BoxManager['validateVncTicket']>>,
  vncTarget: VncTargetResult,
): void {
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
  const upstreamReq = requester.request({
    host: targetUrl.hostname,
    port,
    path: upstreamPath,
    method: 'GET',
    headers: upstreamHeaders,
  });

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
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
    const cleanupViewer = (): void => {
      boxManager.unregisterVncViewer(viewerId);
    };
    socket.on('close', cleanupViewer);
    upstreamSocket.on('close', cleanupViewer);
    socket.on('error', () => {
      cleanupViewer();
      upstreamSocket.destroy();
    });
    upstreamSocket.on('error', () => {
      cleanupViewer();
      socket.destroy();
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
    socket.write(`HTTP/1.1 ${upstreamRes.statusCode ?? 502} Bad Gateway\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  });

  upstreamReq.on('error', () => {
    if (socket instanceof net.Socket && !socket.destroyed) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  upstreamReq.end();
}
