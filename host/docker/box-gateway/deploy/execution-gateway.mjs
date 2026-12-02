import { startExecutionTailcat } from './execution-tailcat.mjs';
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { equal, sendJson, securityHeaders } from '../server/security.mjs';
import { proxyHttp, proxyWebSocket } from '../server/proxy.mjs';
import { DISPLAY_TOKEN_PARAM, DesktopDisplayResolver, PROBE_COMMAND, SHARED_NOVNC_PORT, selectionTokenFor, socketPath, withDisplayQuery } from '../runtime/box-desktop-display.mjs';

/** Fork exec-daemon ports start here (SAND_BOX_FORK_PORT_BASES.execDaemon). */
const FORK_EXEC_PORT_BASE = 14000;
const FORK_PROXY_PORT = 18450;
const MAX_FORK_WINDOW = 256;

/**
 * Viewer target for the VNC slots (issue #61). A box runs two noVNC instances and they differ in what
 * they select: 6080 is the image's own noVNC, pinned to :1 and without a token plugin (`?token=N` is
 * ignored); 6081 is the shared noVNC, which picks the display its token names (`2: localhost:5902` ->
 * `?token=2`). The session the agent draws on is a later display (:2, :3, ... with x11vnc 5900 + N), so
 * the viewer must use the token instance and only the query differs. There is no noVNC on 6080 + N.
 * The gateway shares the box container's network namespace, so it reads the session display from
 * /proc and checks `?token=N` on the box hostname; only when that cannot be resolved does the request
 * keep no display selection (the visible :1 fallback), and it logs so. A 6080 `desktopPort` still
 * serves :1, but a session display is never claimed for it. `probe` and `fetchImpl` can be replaced so
 * the test suite stands in for the box.
 */
export function createViewerRouter({ boxHost, desktopPort = SHARED_NOVNC_PORT, probe: probeOverride, fetchImpl } = {}) {
  const viewers = new Map();
  const probe = probeOverride ?? (() => new Promise((resolve, reject) => {
    execFile('sh', ['-c', PROBE_COMMAND], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(`probe failed: ${error.code ?? error.message}`));
      else resolve({ result: { case: 'success', value: { exitCode: 0, stdout } } });
    });
  }));
  const check = fetchImpl ?? (async url => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      const response = await fetch(url, { method: 'HEAD', redirect: 'error', signal: controller.signal });
      return { status: response.status, headers: Object.fromEntries(response.headers?.entries?.() ?? []) };
    } finally { clearTimeout(timer); }
  });
  /**
   * The port and the display query for one viewer request: always the shared noVNC's port, plus the
   * token that selects the session display (none for :1 or an unresolved fallback).
   */
  return async function viewerTarget(slot) {
    const origin = `http://${boxHost}:${desktopPort}`;
    let viewer = viewers.get(slot);
    if (!viewer) {
      viewer = new DesktopDisplayResolver({ slot, origin, probe, fetchImpl: check, ttlMs: 5_000, retryAfterMs: 15_000, log: line => console.warn(line) });
      viewers.set(slot, viewer);
    }
    const resolved = await viewer.resolve();
    const shown = resolved.state.source === 'session' || resolved.state.source === 'last-seen';
    // Only the token instance turns a token into a display; 6080 would ignore it and show :1.
    const token = shown ? selectionTokenFor(origin, resolved.state.display) : null;
    return { port: desktopPort, query: token ? `${DISPLAY_TOKEN_PARAM}=${token}` : '', display: token ? resolved.state.display : null };
  };
}
/** One authenticated endpoint for the shipped Exec/window/VNC protocols. */
export function createExecutionGateway({ token, boxHost = 'box', boxToken = 'local', ports = {}, tls } = {}) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token ?? '')) throw new Error('A strong execution node key is required');
  if (!/^[A-Za-z0-9.-]+$/.test(boxHost)) throw new Error('Invalid execution desktop hostname');
  // Both slots are desktops of the same box; the fork slot only exists on the older protocol.
  // Both viewer slots are the box's shared noVNC (6081): the fork slot only exists on the older protocol.
  const services = { exec: ports.exec ?? 1337, windows: ports.windows ?? 1339,
    desktop: ports.desktop ?? SHARED_NOVNC_PORT, fork: ports.fork ?? SHARED_NOVNC_PORT };
  const sockets = new Set();
  const viewerTarget = createViewerRouter({ boxHost, desktopPort: services.desktop });
  const authorized = request => equal(request.headers.authorization, `Bearer ${token}`);
  async function route(request) {
    const pathname = request.url.split('?')[0];
    if (pathname.includes('..') || /%2e|%2f|%5c|\\/i.test(pathname)) return null;
    const fork = /^\/exec-fork\/(\d+)(\/[^#]*)$/.exec(pathname);
    if (fork) {
      const index = Number(fork[1]);
      if (!Number.isInteger(index) || index < 0 || index > MAX_FORK_WINDOW) return null;
      const inBox = boxHost === '127.0.0.1' || boxHost === 'localhost';
      return {
        target: new URL(inBox ? `http://127.0.0.1:${FORK_EXEC_PORT_BASE + index}` : `http://${boxHost}:${FORK_PROXY_PORT}`),
        path: inBox ? fork[2] : `/exec-fork/${index}${fork[2]}`,
        token: inBox ? boxToken : token,
      };
    }
    const match = /^\/(exec|windows|vnc\/(desktop|fork))(\/[^#]*)$/.exec(request.url);
    if (!match) return null;
    if (match[2] === 'desktop' || match[2] === 'fork') {
      const viewer = await viewerTarget(match[2]);
      // A noVNC page's socket names its URL in `path=`; the display selects that socket (issue #61).
      const isSocket = request.headers.upgrade?.toLowerCase() === 'websocket';
      const path = isSocket ? withDisplayQuery(socketPath(match[3]), viewer.query) : match[3];
      return { target: new URL(`http://${boxHost}:${viewer.port}`), path, token: boxToken };
    }
    return { target: new URL(`http://${boxHost}:${services[match[1]]}`), path: match[3], token: boxToken };
  }
  const probe = port => new Promise(resolve => {
    const socket = net.connect({ host: boxHost, port });
    const done = ready => { socket.destroy(); resolve(ready); };
    socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.setTimeout(1500, () => done(false));
  });
  async function handle(request, response) {
    securityHeaders(response);
    if (!authorized(request)) { request.resume(); return sendJson(response, 401, { error: 'Unauthorized' }); }
    if (request.method === 'GET' && request.url === '/health') {
      const states = Object.fromEntries(await Promise.all(Object.entries(services).map(async ([name, port]) => [name, await probe(port)])));
      return sendJson(response, 200, { protocol: 'rokbot-execution/v1', ready: Object.values(states).every(Boolean), services: states });
    }
    const destination = await route(request);
    if (!destination || !['GET', 'HEAD', 'POST'].includes(request.method)) { request.resume(); return sendJson(response, 404, { error: 'Not found' }); }
    return proxyHttp(request, response, destination);
  }
  const callback = (request, response) => handle(request, response).catch(() => sendJson(response, 502, { error: 'Execution service unavailable' }));
  const server = tls ? https.createServer(tls, callback) : http.createServer(callback);
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (request, socket, head) => {
    route(request).then(destination => {
      if (!authorized(request) || !request.url.startsWith('/vnc/') || !destination) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      proxyWebSocket(request, socket, head, destination);
    }, () => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'));
  });
  return { server, async start(port = 8443, bind = '0.0.0.0') {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, bind, resolve); }); return server.address();
  }, async close() { for (const socket of sockets) socket.destroy(); if (server.listening) await new Promise(resolve => server.close(resolve)); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Primary ROKBOT_* env vars with GROKBOT_* fallback for smooth .env migration.
  const tokenFile = process.env.ROKBOT_NODE_TOKEN_FILE ?? process.env.GROKBOT_NODE_TOKEN_FILE;
  const token = tokenFile ? (await readFile(tokenFile, 'utf8')).trim() : (process.env.ROKBOT_NODE_TOKEN ?? process.env.GROKBOT_NODE_TOKEN);
  const certFile = process.env.ROKBOT_NODE_TLS_CERT ?? process.env.GROKBOT_NODE_TLS_CERT;
  const keyFile = process.env.ROKBOT_NODE_TLS_KEY ?? process.env.GROKBOT_NODE_TLS_KEY;
  const tls = certFile ? { cert: await readFile(certFile), key: await readFile(keyFile) } : undefined;
  const boxHost = process.env.ROKBOT_BOX_HOST ?? process.env.GROKBOT_BOX_HOST ?? 'box';
  const boxToken = process.env.ROKBOT_BOX_TOKEN ?? process.env.GROKBOT_BOX_TOKEN ?? 'local';
  const desktopPort = Number(process.env.ROKBOT_DESKTOP_PORT ?? process.env.GROKBOT_DESKTOP_PORT ?? 0);
  const ports = Number.isInteger(desktopPort) && desktopPort > 0 && desktopPort <= 65535
    ? { desktop: desktopPort, fork: desktopPort }
    : {};
  const gateway = createExecutionGateway({ token, tls, boxHost, boxToken, ports });
  const address = await gateway.start(Number(process.env.ROKBOT_NODE_PORT ?? process.env.GROKBOT_NODE_PORT ?? 8443), process.env.ROKBOT_NODE_BIND ?? process.env.GROKBOT_NODE_BIND ?? '0.0.0.0');
  const internal = tls && (process.env.ROKBOT_TAILCAT_ENABLED ?? process.env.GROKBOT_TAILCAT_ENABLED) === '1' ? createExecutionGateway({ token, boxHost, boxToken, ports }) : null;
  const tailcatPort = internal ? (await internal.start(0, '127.0.0.1')).port : address.port;
  const tunnel = await startExecutionTailcat(tailcatPort);
  console.log('[execution-node] ready');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await tunnel?.close(); await internal?.close(); await gateway.close(); });
}
