import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { AuthContext } from '../../auth/service.js';
import { validateSameOriginCookieRequest } from '../../util/http.js';
import { AGY_REMOTE_MOUNT_PREFIX, AGY_REMOTE_PLUGIN_ID } from './constants.js';
import { invalidateAgyUpstreamCache, resolveAgyTarget } from './discovery.js';
import { getMachineCookie, getMachineFromReferer, rewriteHeaderUrl, stripTicketFromPath } from './proxy-request.js';
import { checkAgyAuth, type AgyRemoteHttpDeps } from './session.js';

export async function handleAgyRemoteUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  deps: AgyRemoteHttpDeps & { authenticate?: (req: IncomingMessage) => Promise<AuthContext | null> | AuthContext | null },
): Promise<boolean> {
  if (!url.pathname.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
    return false;
  }
  const plugin = deps.engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
  if (!plugin || !plugin.enabled) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  const authCtx = deps.authenticate ? await deps.authenticate(req) : null;
  if (socket.destroyed) return true;
  const authCheck = checkAgyAuth(req, url, authCtx, deps);
  if (!authCheck.ok) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  const csrfErr = validateSameOriginCookieRequest(req, { isBearerAuth: authCheck.isBearerAuth });
  if (csrfErr) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  const queryMachine = url.searchParams.get('machine')?.trim() || null;
  const refererMachine = getMachineFromReferer(req.headers.referer);
  const preferredMachineId = queryMachine ?? refererMachine ?? getMachineCookie(req.headers.cookie);
  const target = await resolveAgyTarget(plugin.config, deps.runtime, authCheck.userId, preferredMachineId, {
    allowMachineFallback: !queryMachine,
    userRole: authCheck.userRole,
  });
  if (socket.destroyed) return true;
  if (!target) {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  const upstreamPath = stripTicketFromPath(req.url || `${url.pathname}${url.search}`);
  if (target.kind === 'tunnel') {
    if (deps.runtime) {
      deps.runtime.tunnelHub.proxyWebSocket(target.session, req, socket, head, upstreamPath);
    } else {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
    return true;
  }
  const upstreamUrl = target.url;
  const up = new URL(upstreamUrl);
  const useTls = up.protocol === 'https:' || up.protocol === 'wss:';
  const port = Number(up.port || (useTls ? 443 : 80));

  let connectSettled = false;
  let backend: net.Socket | tls.TLSSocket | null = null;
  const clearConnectTimeout = () => {
    if (connectSettled) return;
    connectSettled = true;
    clearTimeout(connectTimer);
  };
  const connectTimer = setTimeout(() => {
    if (connectSettled) return;
    connectSettled = true;
    invalidateAgyUpstreamCache();
    if (backend && !backend.destroyed) backend.destroy();
    if (!socket.destroyed) socket.destroy();
  }, 10_000);
  connectTimer.unref?.();

  const onConnect = () => {
    clearConnectTimeout();
    if (socket.destroyed) {
      if (backend && !backend.destroyed) backend.destroy();
      return;
    }
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = up.host;
    if (typeof req.headers.origin === 'string') {
      headers.origin = rewriteHeaderUrl(req.headers.origin, upstreamUrl);
    }
    if (typeof req.headers.referer === 'string') {
      headers.referer = rewriteHeaderUrl(req.headers.referer, upstreamUrl);
    }
    delete headers['authorization'];
    delete headers['cookie'];
    let raw = `${req.method || 'GET'} ${upstreamPath} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) raw += `${k}: ${item}\r\n`;
      } else {
        raw += `${k}: ${v}\r\n`;
      }
    }
    raw += '\r\n';
    backend!.write(raw);
    if (head && head.length > 0) backend!.write(head);
    backend!.pipe(socket);
    socket.pipe(backend!);
  };
  backend = useTls
    ? tls.connect({ host: up.hostname, port, servername: up.hostname }, onConnect)
    : net.connect(port, up.hostname, onConnect);
  backend.on('error', () => {
    clearConnectTimeout();
    invalidateAgyUpstreamCache();
    if (!socket.destroyed) socket.destroy();
  });
  socket.on('error', () => {
    clearConnectTimeout();
    if (backend && !backend.destroyed) backend.destroy();
  });
  backend.on('close', () => {
    clearConnectTimeout();
    if (!socket.destroyed) socket.end();
  });
  socket.on('close', () => {
    const wasConnecting = !connectSettled;
    clearConnectTimeout();
    if (backend && !backend.destroyed) {
      if (wasConnecting) backend.destroy();
      else backend.end();
    }
  });
  return true;
}
