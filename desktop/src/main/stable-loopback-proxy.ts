import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';

const DEFAULT_ALLOWED_PREFIXES = ['/plugins/', '/plugin-ui/', '/local/plugins/', '/vnc/'] as const;

export const LOCAL_PROXY_TOKEN_HEADER = 'x-rokbot-local-token';
export const LOCAL_PROXY_COOKIE_NAME = '__rokbot_local_auth';
export const LOCAL_PROXY_BOOTSTRAP_PARAM = '__rokbot_token';
export const LOCAL_PROXY_BOOTSTRAP_TTL_MS = 15_000;

/**
 * Single-use, short-lived bootstrap nonce store so external browser launches never
 * place the persistent local proxy `authToken` into URL query strings.
 */
export class LocalProxyBootstrapNonceStore {
  private readonly nonces = new Map<string, number>();

  issue(ttlMs = LOCAL_PROXY_BOOTSTRAP_TTL_MS): string {
    this.prune();
    const nonce = crypto.randomBytes(24).toString('hex');
    this.nonces.set(nonce, Date.now() + Math.max(100, ttlMs));
    if (this.nonces.size > 256) {
      const oldest = this.nonces.keys().next().value;
      if (oldest !== undefined) this.nonces.delete(oldest);
    }
    return nonce;
  }

  consume(candidate: string): boolean {
    this.prune();
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    const now = Date.now();
    for (const [nonce, expiresAt] of this.nonces) {
      if (timingSafeTokenEqual(trimmed, nonce)) {
        this.nonces.delete(nonce);
        return expiresAt >= now;
      }
    }
    return false;
  }

  clear(): void {
    this.nonces.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [nonce, expiresAt] of this.nonces) {
      if (expiresAt < now) {
        this.nonces.delete(nonce);
      }
    }
  }
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function computeLocalProxySessionCookie(token: string): string {
  return crypto.createHmac('sha256', token).update('rokbot-local-proxy-session-v1').digest('hex');
}

export function parseCookieValue(rawCookie: string | string[] | undefined, name: string): string | null {
  const joined = Array.isArray(rawCookie) ? rawCookie.join('; ') : (rawCookie ?? '');
  if (!joined) return null;
  for (const part of joined.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export function stripCookieFromHeader(rawCookie: string | string[] | undefined, name: string): string | undefined {
  const joined = Array.isArray(rawCookie) ? rawCookie.join('; ') : (rawCookie ?? '');
  if (!joined) return undefined;
  const kept = joined
    .split(';')
    .map((p) => p.trim())
    .filter((p) => {
      const eq = p.indexOf('=');
      return eq <= 0 || p.slice(0, eq).trim() !== name;
    });
  return kept.length > 0 ? kept.join('; ') : undefined;
}

export function isAuthorizedLocalProxyRequest(
  req: http.IncomingMessage,
  expectedToken: string,
  opts?: { allowCookie?: boolean },
): boolean {
  if (!expectedToken) return false;
  const hdrToken = req.headers[LOCAL_PROXY_TOKEN_HEADER];
  if (typeof hdrToken === 'string' && hdrToken.trim() && timingSafeTokenEqual(hdrToken.trim(), expectedToken)) {
    return true;
  }
  const authHdr = req.headers.authorization;
  if (typeof authHdr === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(authHdr.trim());
    if (m?.[1] && timingSafeTokenEqual(m[1].trim(), expectedToken)) {
      return true;
    }
  }
  if (opts?.allowCookie !== false) {
    const cookieVal = parseCookieValue(req.headers.cookie, LOCAL_PROXY_COOKIE_NAME);
    if (cookieVal && timingSafeTokenEqual(cookieVal, computeLocalProxySessionCookie(expectedToken))) {
      return true;
    }
  }
  return false;
}

export function tryConsumeLocalProxyBootstrap(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  expectedToken: string,
  nonceStore?: LocalProxyBootstrapNonceStore,
): boolean {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  let parsed: URL;
  try {
    parsed = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return false;
  }
  const candidate = parsed.searchParams.get(LOCAL_PROXY_BOOTSTRAP_PARAM);
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const matched = nonceStore
    ? nonceStore.consume(trimmed)
    : timingSafeTokenEqual(trimmed, expectedToken);
  if (!matched) {
    return false;
  }
  parsed.searchParams.delete(LOCAL_PROXY_BOOTSTRAP_PARAM);
  const cleanLocation = `${parsed.pathname}${parsed.search}` || '/';
  const sessionVal = computeLocalProxySessionCookie(expectedToken);
  res.writeHead(302, {
    Location: cleanLocation,
    'Set-Cookie': `${LOCAL_PROXY_COOKIE_NAME}=${sessionVal}; Path=/; HttpOnly; SameSite=Lax`,
    'Cache-Control': 'no-store',
  });
  res.end();
  return true;
}

export function sanitizeLocalProxyOutboundHeaders(headers: Record<string, string | string[] | undefined>): void {
  for (const k of Object.keys(headers)) {
    const lower = k.toLowerCase();
    if (lower === LOCAL_PROXY_TOKEN_HEADER) {
      delete headers[k];
    } else if (lower === 'cookie') {
      const cleaned = stripCookieFromHeader(headers[k], LOCAL_PROXY_COOKIE_NAME);
      if (cleaned) headers[k] = cleaned;
      else delete headers[k];
    }
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function isAllowedLoopbackHostHeader(
  rawHost: string | string[] | undefined,
  extraAllowedHost?: string,
): boolean {
  const hostVal = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  const hostHdr = typeof hostVal === 'string' ? hostVal.trim() : '';
  if (!hostHdr) return false;
  if (/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHdr)) {
    return true;
  }
  if (extraAllowedHost && extraAllowedHost !== '0.0.0.0' && extraAllowedHost !== '::') {
    const bare = hostHdr.replace(/:\d+$/, '').toLowerCase();
    if (bare === extraAllowedHost.toLowerCase()) {
      return true;
    }
  }
  return false;
}

export interface AllowedLoopbackOriginOptions {
  /** Exact loopback listening port of this server (`http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`). */
  allowedPort?: number;
  /** Additional explicit allowed origins (e.g. configured Desktop renderer dev origin). */
  expectedOrigins?: readonly string[];
}

export function getConfiguredDesktopDevOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const devUrl = env.ROKBOT_WEB_URL?.trim();
  if (!devUrl) return [];
  try {
    const parsed = new URL(devUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return [parsed.origin];
    }
  } catch {
    // ignore invalid ROKBOT_WEB_URL
  }
  return [];
}

function normalizeExpectedOriginSet(expectedOrigins?: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!expectedOrigins) return out;
  for (const raw of expectedOrigins) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.add(parsed.origin.toLowerCase());
      } else if (parsed.protocol === 'rokbot-app:' && parsed.hostname.toLowerCase() === 'app') {
        out.add('rokbot-app://app');
      }
    } catch {
      // ignore invalid origin entry
    }
  }
  return out;
}

export function isAllowedLoopbackOriginHeader(
  rawOrigin: string | string[] | undefined,
  options?: AllowedLoopbackOriginOptions,
): boolean {
  if (rawOrigin === undefined) {
    // Absent Origin is allowed for non-browser callers, authenticated tunnels, and same-origin GETs.
    return true;
  }
  if (Array.isArray(rawOrigin)) {
    if (rawOrigin.length !== 1) return false;
    return isAllowedLoopbackOriginHeader(rawOrigin[0], options);
  }
  const originHdr = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
  if (!originHdr || originHdr.toLowerCase() === 'null') {
    return false;
  }
  try {
    const parsed = new URL(originHdr);
    if (parsed.protocol === 'rokbot-app:') {
      return parsed.hostname.toLowerCase() === 'app';
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const expected = normalizeExpectedOriginSet(options?.expectedOrigins);
      if (expected.has(parsed.origin.toLowerCase())) {
        return true;
      }
      const allowedPort = options?.allowedPort;
      if (
        parsed.protocol === 'http:' &&
        typeof allowedPort === 'number' &&
        Number.isInteger(allowedPort) &&
        allowedPort > 0 &&
        allowedPort <= 65535 &&
        isLoopbackHostname(parsed.hostname)
      ) {
        const effectivePort = parsed.port ? Number(parsed.port) : 80;
        return effectivePort === allowedPort;
      }
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

export function hasStrictJsonContentType(req: http.IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  const val = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : undefined) : raw;
  if (typeof val !== 'string') return false;
  const mediaType = val.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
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
  expectedOrigins?: readonly string[];
  localToken?: string;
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
  private readonly expectedOrigins: readonly string[];
  readonly authToken: string;
  private readonly bootstrapNonces = new LocalProxyBootstrapNonceStore();
  private server: http.Server | null = null;
  private actualPort = 0;
  private readonly activeSockets = new Set<Duplex>();

  constructor(opts: StableLoopbackProxyOptions) {
    this.preferredPort = opts.preferredPort ?? 0;
    this.resolveUpstream = opts.resolveUpstream;
    this.allowedPathPrefixes = opts.allowedPathPrefixes ?? DEFAULT_ALLOWED_PREFIXES;
    this.expectedOrigins = opts.expectedOrigins ?? [];
    this.authToken = opts.localToken?.trim() || crypto.randomBytes(32).toString('hex');
  }

  issueBootstrapNonce(ttlMs?: number): string {
    return this.bootstrapNonces.issue(ttlMs);
  }

  private getAllowedOriginOptions(): AllowedLoopbackOriginOptions {
    return {
      allowedPort: this.actualPort,
      expectedOrigins: [...this.expectedOrigins, ...getConfiguredDesktopDevOrigins()],
    };
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string | null {
    if (!this.server || this.actualPort <= 0) return null;
    return `http://127.0.0.1:${this.actualPort}`;
  }

  private isAllowedPath(rawUrl: string): boolean {
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      return false;
    }
    const rawPathname = rawUrl.split(/[?#]/, 1)[0] || '/';
    if (rawPathname.includes('..') || rawPathname.includes('\\') || rawPathname.includes('\0')) {
      return false;
    }
    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      return false;
    }
    if (
      !decodedPathname.startsWith('/') ||
      decodedPathname.startsWith('//') ||
      decodedPathname.includes('..') ||
      decodedPathname.includes('\\') ||
      decodedPathname.includes('\0')
    ) {
      return false;
    }
    const normalizedPathname = path.posix.normalize(decodedPathname);
    if (!normalizedPathname.startsWith('/') || normalizedPathname.startsWith('//')) {
      return false;
    }
    const matchesAllowed = (candidate: string): boolean => {
      if (candidate === '/plugins/agy-remote' || candidate === '/plugins/coding-workbench') return true;
      return this.allowedPathPrefixes.some((prefix) => candidate.startsWith(prefix));
    };
    return (
      matchesAllowed(rawPathname) &&
      matchesAllowed(decodedPathname) &&
      matchesAllowed(normalizedPathname)
    );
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
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden Host header' }));
      return;
    }
    if (!isAllowedLoopbackOriginHeader(req.headers.origin, this.getAllowedOriginOptions())) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden Origin header' }));
      return;
    }
    if (tryConsumeLocalProxyBootstrap(req, res, this.authToken, this.bootstrapNonces)) {
      return;
    }
    if (!isAuthorizedLocalProxyRequest(req, this.authToken)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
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
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    sanitizeLocalProxyOutboundHeaders(headers);
    headers.host = up.host;

    const proxyReq = mod.request(
      {
        hostname: up.hostname,
        port: up.port || (useTls ? 443 : 80),
        method: req.method,
        path: rawUrl,
        headers: headers as http.OutgoingHttpHeaders,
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
    if (
      !isAllowedLoopbackHostHeader(req.headers.host) ||
      !isAllowedLoopbackOriginHeader(req.headers.origin, this.getAllowedOriginOptions())
    ) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthorizedLocalProxyRequest(req, this.authToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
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
      sanitizeLocalProxyOutboundHeaders(headers);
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
