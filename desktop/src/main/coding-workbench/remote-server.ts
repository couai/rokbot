import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import {
  connectRawWebSocket,
  acceptRawWebSocket,
  forwardTunnelHttpRequest,
  isValidTunnelPath,
  type RawWsClient,
} from '../raw-ws.js';
import {
  getConfiguredDesktopDevOrigins,
  hasStrictJsonContentType,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOriginHeader,
  isAuthorizedLocalProxyRequest,
  LOCAL_PROXY_TOKEN_HEADER,
  LocalProxyBootstrapNonceStore,
  tryConsumeLocalProxyBootstrap,
  type AllowedLoopbackOriginOptions,
} from '../stable-loopback-proxy.js';
import { SensitivePathError } from '../local-exec.js';
import { LocalToolDeniedError } from '../local-permissions.js';
import type { CodingWorkbenchService } from './index.js';
import type { WorkbenchApprovalDecision, WorkbenchEngineId, WorkbenchImageAttachment, WorkbenchLifecycleEvent, WorkbenchPermissionMode, WorkbenchThread } from './types.js';
import {
  buildWorkbenchUiHtml,
  isValidWorkbenchThreadId,
  WORKBENCH_APP_SCRIPT_MARKER,
} from './workbench-ui-html.js';
import { validateGitBranchName } from './workspace.js';

function detectLanIp(): string | null {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        return info.address;
      }
    }
  }
  return null;
}

/**
 * Extracts the single trusted Workbench inline application script body identified by
 * `WORKBENCH_APP_SCRIPT_MARKER`. Returns `null` if missing or if multiple marked scripts
 * appear (fail-closed against injected `<script>` tags).
 */
export function extractTrustedWorkbenchScriptBody(html: string): string | null {
  const matchedBodies: string[] = [];
  const scriptTagRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptTagRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = (match[2] ?? '').replace(/\r\n/g, '\n');
    if (/\bsrc\s*=/i.test(attrs) || body.trim().length === 0) continue;
    if (body.trimStart().startsWith(WORKBENCH_APP_SCRIPT_MARKER)) {
      matchedBodies.push(body);
    }
  }
  return matchedBodies.length === 1 ? matchedBodies[0]! : null;
}

/**
 * Builds a strict Content-Security-Policy header for the self-contained Workbench HTML UI,
 * pinning only the single trusted inline application `<script>` via SHA-256 hash while
 * preserving inline styles, data/blob image previews, and same-origin/WebSocket API traffic.
 */
export function buildWorkbenchUiCspHeader(html: string): string {
  const trustedScriptBody = extractTrustedWorkbenchScriptBody(html);
  const scriptHashes: string[] = [];
  if (trustedScriptBody !== null) {
    const digest = crypto.createHash('sha256').update(trustedScriptBody, 'utf8').digest('base64');
    scriptHashes.push(`'sha256-${digest}'`);
  }
  const scriptSrc = ["'self'", ...scriptHashes].join(' ');
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function makeHttpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function parseOptionalGitBranch(value: unknown, fieldName: string): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    return validateGitBranchName(value);
  } catch (err) {
    throw makeHttpError(400, err instanceof Error ? err.message : `Invalid ${fieldName}`);
  }
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 40 * 1024 * 1024): Promise<Record<string, unknown>> {
  const method = (req.method ?? 'GET').toUpperCase();
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && !hasStrictJsonContentType(req)) {
    req.resume();
    return Promise.reject(makeHttpError(415, 'Content-Type must be application/json'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (c: Buffer) => {
      if (settled) return;
      total += c.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy(makeHttpError(413, 'Body too large'));
        reject(makeHttpError(413, 'Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(makeHttpError(400, err instanceof Error ? err.message : 'Invalid JSON body'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export interface EmbeddedWorkbenchHttpOptions {
  service: CodingWorkbenchService;
  host?: string;
  port?: number;
  pickDirectory?: () => Promise<string | null>;
  expectedOrigins?: readonly string[];
  localToken?: string;
}

/**
 * Local loopback HTTP + SSE + WebSocket server hosting the T3 Code-style Coding Workbench UI & API.
 * Proxied to remote clients via `DesktopCodingWorkbenchRemoteService` reverse WS tunnel.
 */
export class EmbeddedWorkbenchHttpServer {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly activeTerminalSockets = new Set<RawWsClient>();
  private unsubEvents: (() => void) | null = null;
  readonly authToken: string;
  private readonly bootstrapNonces = new LocalProxyBootstrapNonceStore();

  constructor(private readonly opts: EmbeddedWorkbenchHttpOptions) {
    this.authToken = opts.localToken?.trim() || crypto.randomBytes(32).toString('hex');
  }

  issueBootstrapNonce(ttlMs?: number): string {
    return this.bootstrapNonces.issue(ttlMs);
  }

  private getAllowedOriginOptions(): AllowedLoopbackOriginOptions {
    return {
      allowedPort: this.boundPort,
      expectedOrigins: [...(this.opts.expectedOrigins ?? []), ...getConfiguredDesktopDevOrigins()],
    };
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string | null {
    if (!this.server || this.boundPort <= 0) return null;
    return `http://127.0.0.1:${this.boundPort}`;
  }

  private listenOnce(server: http.Server, host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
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
      server.listen(port, host);
    });
  }

  async start(): Promise<string> {
    if (this.url) return this.url;
    const host = this.opts.host ?? '127.0.0.1';
    const preferredPort = this.opts.port ?? 18998;

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          if (err instanceof LocalToolDeniedError) {
            sendJson(res, 403, {
              ok: false,
              code: err.code,
              tool: err.tool,
              permission: err.permission,
              error: err.message,
            });
            return;
          }
          if (err instanceof SensitivePathError) {
            sendJson(res, 403, {
              ok: false,
              code: 'SENSITIVE_PATH_BLOCKED',
              error: err.message,
            });
            return;
          }
          const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
          sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
        } else {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      });
    });
    server.requestTimeout = 0;
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });

    let port: number;
    try {
      port = await this.listenOnce(server, host, preferredPort);
    } catch (err) {
      if (preferredPort > 0 && (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
        port = await this.listenOnce(server, host, 0);
      } else {
        throw err;
      }
    }

    this.server = server;
    this.boundPort = port;
    this.unsubEvents = this.opts.service.subscribe((event) => {
      const payload = `data: ${JSON.stringify(event)}\n\n`;
      for (const client of [...this.sseClients]) {
        try {
          client.write(payload);
        } catch {
          this.sseClients.delete(client);
        }
      }
    });
    return this.url!;
  }

  closeActiveSessions(): void {
    for (const res of [...this.sseClients]) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    for (const ws of [...this.activeTerminalSockets]) {
      this.activeTerminalSockets.delete(ws);
      ws.close(1000, 'account switch');
    }
    this.bootstrapNonces.clear();
  }

  async stop(): Promise<void> {
    this.unsubEvents?.();
    this.unsubEvents = null;
    this.closeActiveSessions();
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      try {
        srv.closeAllConnections?.();
      } catch {
        // ignore
      }
      srv.close(() => resolve());
      setTimeout(resolve, 1_500).unref?.();
    });
  }

  private async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (
      !isAllowedLoopbackHostHeader(req.headers.host, this.opts.host) ||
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
    let u: URL;
    try {
      u = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      socket.destroy();
      return;
    }
    if (u.pathname !== '/api/terminal') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const threadId = u.searchParams.get('threadId')?.trim() || '';
    const approvalId = u.searchParams.get('approvalId')?.trim() || undefined;
    const cols = Number.parseInt(u.searchParams.get('cols') ?? '80', 10) || 80;
    const rows = Number.parseInt(u.searchParams.get('rows') ?? '24', 10) || 24;
    if (!threadId) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let thread: WorkbenchThread;
    try {
      thread = await this.opts.service.authorizeTerminalAttach(threadId, { approvalId });
    } catch (err) {
      if (err instanceof LocalToolDeniedError || err instanceof SensitivePathError) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 404;
      socket.write(`HTTP/1.1 ${status === 404 ? '404 Not Found' : '500 Internal Server Error'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (socket.destroyed) return;

    let ptyHandle: ReturnType<CodingWorkbenchService['ptyManager']['attach']> | null = null;
    let ws: RawWsClient | null = null;
    ws = acceptRawWebSocket(req, socket, head, {
      onMessage: (data) => {
        if (!ptyHandle) return;
        try {
          const msg = JSON.parse(data.toString('utf8')) as { type?: string; data?: string; cols?: number; rows?: number };
          if (msg.type === 'input' && typeof msg.data === 'string') {
            ptyHandle.write(msg.data);
          } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
            ptyHandle.resize(msg.cols, msg.rows);
          } else if (msg.type === 'kill') {
            ptyHandle.kill();
          }
        } catch {
          // Treat raw text as direct stdin if not JSON
          ptyHandle.write(data.toString('utf8'));
        }
      },
      onClose: () => {
        if (ws) this.activeTerminalSockets.delete(ws);
        ptyHandle?.detach();
      },
      onError: () => {
        if (ws) this.activeTerminalSockets.delete(ws);
        ptyHandle?.detach();
      },
    });
    if (!ws) return;
    this.activeTerminalSockets.add(ws);

    ptyHandle = this.opts.service.ptyManager.attach(thread.id, thread.cwd, cols, rows, {
      onData: (chunk) => {
        ws.sendText(JSON.stringify({ type: 'data', data: chunk.toString('utf8') }));
      },
      onExit: (code) => {
        ws.sendText(JSON.stringify({ type: 'exit', code }));
      },
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHostHeader(req.headers.host, this.opts.host)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden Host header' });
      return;
    }
    if (!isAllowedLoopbackOriginHeader(req.headers.origin, this.getAllowedOriginOptions())) {
      sendJson(res, 403, { ok: false, error: 'Forbidden Origin header' });
      return;
    }
    if (tryConsumeLocalProxyBootstrap(req, res, this.authToken, this.bootstrapNonces)) {
      return;
    }
    if (!isAuthorizedLocalProxyRequest(req, this.authToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') &&
      !hasStrictJsonContentType(req)
    ) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    // 1. Health
    if (pathname === '/api/health' || pathname === '/__wb_health') {
      const engines = await this.opts.service.detectEngines();
      const summary = this.opts.service.getRuntimeSummary();
      sendJson(res, 200, {
        ok: true,
        version: '2.0.0',
        ...summary,
        engineDetails: engines.map((e) => ({
          id: e.id,
          name: e.name,
          available: e.available,
          version: e.version,
          executable: e.executable,
        })),
      });
      return;
    }

    // 2. SSE Stream
    if ((pathname === '/api/events' || pathname === '/__wb_events') && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          this.sseClients.delete(res);
        }
      }, 20_000);
      keepAlive.unref?.();
      req.on('close', () => {
        clearInterval(keepAlive);
        this.sseClients.delete(res);
      });
      return;
    }

    // 3. Snapshot & Engines
    if (pathname === '/api/snapshot' && method === 'GET') {
      sendJson(res, 200, await this.opts.service.getSnapshot());
      return;
    }
    if (pathname === '/api/engines/detect' && method === 'POST') {
      const body = await readJsonBody(req);
      const engines = await this.opts.service.detectEngines(body.force !== false);
      sendJson(res, 200, { ok: true, engines });
      return;
    }
    if (pathname === '/api/engines/paths' && method === 'POST') {
      const body = await readJsonBody(req);
      const approvalId = typeof body.approvalId === 'string' && body.approvalId.trim() ? body.approvalId.trim() : undefined;
      const engines = await this.opts.service.setCustomCliPaths(
        {
          codexPath: typeof body.codexPath === 'string' ? body.codexPath : undefined,
          claudePath: typeof body.claudePath === 'string' ? body.claudePath : undefined,
          agyPath: typeof body.agyPath === 'string' ? body.agyPath : undefined,
          acpCommand: typeof body.acpCommand === 'string' ? body.acpCommand : undefined,
        },
        approvalId ? { approvalId } : undefined,
      );
      sendJson(res, 200, { ok: true, engines, customPaths: this.opts.service.getCustomCliPaths() });
      return;
    }

    // 4. Filesystem browser (for remote adding projects)
    if (pathname === '/api/fs/list' && method === 'GET') {
      const dir = u.searchParams.get('path') || undefined;
      sendJson(res, 200, await this.opts.service.browseDirectory(dir));
      return;
    }

    // 5. Projects
    if (pathname === '/api/projects/pick' && method === 'POST') {
      if (!this.opts.pickDirectory) {
        sendJson(res, 501, { ok: false, error: 'Native picker unavailable' });
        return;
      }
      const chosen = await this.opts.pickDirectory();
      if (!chosen) {
        sendJson(res, 200, { ok: true, cancelled: true, project: null });
        return;
      }
      const project = await this.opts.service.addProject(chosen);
      sendJson(res, 200, { ok: true, project });
      return;
    }
    if (pathname === '/api/projects' && method === 'GET') {
      const snap = await this.opts.service.getSnapshot();
      sendJson(res, 200, { ok: true, projects: snap.projects });
      return;
    }
    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readJsonBody(req);
      const project = await this.opts.service.addProject(String(body.path ?? ''));
      sendJson(res, 201, { ok: true, project });
      return;
    }
    const projBranchesMatch = /^\/api\/projects\/([^/]+)\/branches$/.exec(pathname);
    if (projBranchesMatch && method === 'GET') {
      const resData = await this.opts.service.listBranches(decodeURIComponent(projBranchesMatch[1]!));
      sendJson(res, 200, { ok: true, ...resData });
      return;
    }
    const projItemMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projItemMatch && method === 'DELETE') {
      await this.opts.service.removeProject(decodeURIComponent(projItemMatch[1]!));
      sendJson(res, 200, { ok: true });
      return;
    }

    // 6. Local Codex sessions discovery & import
    if (pathname === '/api/sessions/local' && method === 'GET') {
      const limit = Number.parseInt(u.searchParams.get('limit') ?? '40', 10) || 40;
      const sessions = await this.opts.service.listLocalSessions(limit);
      sendJson(res, 200, { ok: true, sessions });
      return;
    }
    if (pathname === '/api/sessions/import' && method === 'POST') {
      const body = await readJsonBody(req);
      const thread = await this.opts.service.importLocalSession(String(body.sessionId ?? ''));
      sendJson(res, 201, { ok: true, thread });
      return;
    }

    // 7. Media serving
    const mediaMatch = /^\/api\/media\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (mediaMatch && method === 'GET') {
      const file = await this.opts.service.getMediaFile(
        decodeURIComponent(mediaMatch[1]!),
        decodeURIComponent(mediaMatch[2]!),
      );
      if (!file) {
        sendJson(res, 404, { ok: false, error: 'Media not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': file.mimeType,
        'Content-Length': String(file.bytes.length),
        'Cache-Control': 'private, max-age=3600',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(file.bytes);
      return;
    }

    // 8. Threads
    if (pathname === '/api/threads' && method === 'GET') {
      const snap = await this.opts.service.getSnapshot();
      const projectId = u.searchParams.get('projectId')?.trim();
      const status = u.searchParams.get('status')?.trim();
      let threads = snap.threads;
      if (projectId) threads = threads.filter((t) => t.projectId === projectId);
      if (status && status !== 'all') {
        if (status === 'waiting') threads = threads.filter((t) => t.status === 'awaiting_approval');
        else threads = threads.filter((t) => t.status === status);
      }
      sendJson(res, 200, { ok: true, threads });
      return;
    }
    if (pathname === '/api/threads' && method === 'POST') {
      const body = await readJsonBody(req);
      const branch = parseOptionalGitBranch(body.branch, 'branch');
      const baseBranch = parseOptionalGitBranch(body.baseBranch, 'baseBranch');
      const thread = await this.opts.service.createThread({
        projectId: String(body.projectId ?? ''),
        title: typeof body.title === 'string' ? body.title : undefined,
        engine:
          body.engine === 'claude' || body.engine === 'agy' || body.engine === 'acp'
            ? (body.engine as WorkbenchEngineId)
            : 'codex',
        model: typeof body.model === 'string' ? body.model : undefined,
        effort: typeof body.effort === 'string' ? body.effort : undefined,
        permissionMode: typeof body.permissionMode === 'string' ? (body.permissionMode as WorkbenchPermissionMode) : undefined,
        useWorktree: Boolean(body.useWorktree),
        branch,
        baseBranch,
      });
      sendJson(res, 201, { ok: true, thread });
      return;
    }

    const threadActionMatch = /^\/api\/threads\/([^/]+)\/(.+)$/.exec(pathname);
    if (threadActionMatch) {
      const threadId = decodeURIComponent(threadActionMatch[1]!);
      const action = threadActionMatch[2]!;
      if (action === 'turns' && method === 'POST') {
        const body = await readJsonBody(req);
        const images = Array.isArray(body.images) ? (body.images as WorkbenchImageAttachment[]) : undefined;
        await this.opts.service.sendTurn({
          threadId,
          prompt: String(body.prompt ?? ''),
          images,
          engine:
            body.engine === 'claude' || body.engine === 'codex' || body.engine === 'agy' || body.engine === 'acp'
              ? (body.engine as WorkbenchEngineId)
              : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          effort: typeof body.effort === 'string' ? body.effort : undefined,
          permissionMode: typeof body.permissionMode === 'string' ? (body.permissionMode as WorkbenchPermissionMode) : undefined,
        });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'interrupt' && method === 'POST') {
        await this.opts.service.interruptThread(threadId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'diff' && method === 'GET') {
        sendJson(res, 200, await this.opts.service.getDiffSummary(threadId));
        return;
      }
      if (action === 'discard' && method === 'POST') {
        const body = await readJsonBody(req);
        const files = await this.opts.service.discardFile(threadId, String(body.filePath ?? ''));
        sendJson(res, 200, { ok: true, files });
        return;
      }
      if (action === 'commit' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await this.opts.service.commit(threadId, String(body.message ?? ''));
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (action === 'push' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await this.opts.service.push(threadId, body.setUpstream !== false);
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (action === 'pr' && method === 'POST') {
        const body = await readJsonBody(req);
        const base = parseOptionalGitBranch(body.base, 'base');
        const out = await this.opts.service.createPr(threadId, {
          title: String(body.title ?? ''),
          body: typeof body.body === 'string' ? body.body : undefined,
          base,
          draft: Boolean(body.draft),
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (action === 'checkpoints' && method === 'GET') {
        sendJson(res, 200, { ok: true, checkpoints: await this.opts.service.listCheckpoints(threadId) });
        return;
      }
      const revertMatch = /^checkpoints\/([^/]+)\/revert$/.exec(action);
      if (revertMatch && method === 'POST') {
        const thread = await this.opts.service.revertCheckpoint(threadId, decodeURIComponent(revertMatch[1]!));
        sendJson(res, 200, { ok: true, thread });
        return;
      }
      if (action === 'review-comment' && method === 'POST') {
        const body = await readJsonBody(req);
        await this.opts.service.sendReviewComment(threadId, {
          filePath: String(body.filePath ?? ''),
          startLine: Number(body.startLine ?? 1),
          endLine: body.endLine !== undefined ? Number(body.endLine) : undefined,
          side: body.side === 'old' ? 'old' : 'new',
          codeExcerpt: typeof body.codeExcerpt === 'string' ? body.codeExcerpt : undefined,
          comment: String(body.comment ?? ''),
          engine:
            body.engine === 'claude' || body.engine === 'codex' || body.engine === 'agy' || body.engine === 'acp'
              ? (body.engine as WorkbenchEngineId)
              : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          effort: typeof body.effort === 'string' ? body.effort : undefined,
          permissionMode: typeof body.permissionMode === 'string' ? (body.permissionMode as WorkbenchPermissionMode) : undefined,
        });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'open-in' && method === 'POST') {
        const body = await readJsonBody(req);
        const target = String(body.target ?? 'finder');
        if (!['cursor', 'vscode', 'finder', 'terminal'].includes(target)) {
          sendJson(res, 400, { ok: false, error: 'Invalid open-in target' });
          return;
        }
        await this.opts.service.openIn(threadId, target as 'cursor' | 'vscode' | 'finder' | 'terminal');
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'command' && method === 'POST') {
        const body = await readJsonBody(req);
        const approvalId = typeof body.approvalId === 'string' && body.approvalId.trim() ? body.approvalId.trim() : undefined;
        const out = await this.opts.service.runCommand(
          threadId,
          String(body.command ?? ''),
          approvalId ? { approvalId } : undefined,
        );
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
    }

    const threadItemMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
    if (threadItemMatch) {
      const threadId = decodeURIComponent(threadItemMatch[1]!);
      if (method === 'GET') {
        const snap = await this.opts.service.getSnapshot();
        const thread = snap.threads.find((t) => t.id === threadId);
        if (!thread) {
          sendJson(res, 404, { ok: false, error: 'Thread not found' });
          return;
        }
        sendJson(res, 200, { ok: true, thread });
        return;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const thread = await this.opts.service.updateThread(threadId, {
          title: typeof body.title === 'string' ? body.title : undefined,
          engine:
            body.engine === 'claude' || body.engine === 'codex' || body.engine === 'agy' || body.engine === 'acp'
              ? (body.engine as WorkbenchEngineId)
              : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          effort: typeof body.effort === 'string' ? body.effort : undefined,
          permissionMode: typeof body.permissionMode === 'string' ? (body.permissionMode as WorkbenchPermissionMode) : undefined,
        });
        sendJson(res, 200, { ok: true, thread });
        return;
      }
      if (method === 'DELETE') {
        const cleanupWorktree = u.searchParams.get('cleanupWorktree') === '1';
        const deleteBranch = u.searchParams.get('deleteBranch') === '1';
        await this.opts.service.deleteThread(threadId, { cleanupWorktree, deleteBranch });
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // 9. Approvals
    const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
    if (approvalMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const decision = String(body.decision ?? 'decline') as WorkbenchApprovalDecision;
      const answers =
        body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
          ? (body.answers as Record<string, string>)
          : undefined;
      const resolved = this.opts.service.resolveApproval(decodeURIComponent(approvalMatch[1]!), decision, answers);
      if (!resolved) {
        sendJson(res, 404, { ok: false, error: 'Approval request not found or already resolved' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // 10. Built-in T3 Code-style Web UI
    const uiThreadMatch = /^\/(?:c|t)\/([^/]+)\/?$/.exec(pathname);
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html' || uiThreadMatch)) {
      let initialThreadId: string | undefined;
      if (uiThreadMatch) {
        let decodedThreadId: string;
        try {
          decodedThreadId = decodeURIComponent(uiThreadMatch[1]!);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Invalid thread ID' });
          return;
        }
        if (!isValidWorkbenchThreadId(decodedThreadId)) {
          sendJson(res, 400, { ok: false, error: 'Invalid thread ID' });
          return;
        }
        initialThreadId = decodedThreadId;
      }
      const langParam = u.searchParams.get('lang') === 'en' ? 'en' : 'zh';
      const html = buildWorkbenchUiHtml({
        initialThreadId,
        defaultLang: langParam,
      });
      const data = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(data.length),
        'Cache-Control': 'no-store',
        'Content-Security-Policy': buildWorkbenchUiCspHeader(html),
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(data);
      return;
    }

    sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
  }
}

export interface DesktopWorkbenchRemoteOptions {
  service: CodingWorkbenchService;
  machineId: string;
  label?: string;
  preferredPort?: number;
  pickDirectory?: () => Promise<string | null>;
  expectedOrigins?: readonly string[];
  getAccount: () => Promise<{ id?: string; gatewayUrl: string; token: string } | null>;
  getTailcatBaseUrl?: () => string | null;
}

/**
 * Desktop Coding Workbench remote service: starts local loopback HTTP/SSE/WS server
 * and connects a reverse WebSocket tunnel to Host `/local/plugins/coding-workbench/tunnel`.
 */
export class DesktopCodingWorkbenchRemoteService {
  readonly server: EmbeddedWorkbenchHttpServer;
  private started = false;
  private tunnelClient: RawWsClient | null = null;
  private activeTunnel: { abort(): void } | null = null;
  private tunnelConnected = false;
  private tunnelUnsupportedAccountId: string | null = null;
  private tunnelGen = 0;
  private backoffMs = 1_500;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeHttpReqs = new Map<string, http.ClientRequest>();
  private readonly activeLocalWs = new Map<string, RawWsClient>();
  private readonly pendingLocalWs = new Map<string, { abort: () => void; closed: boolean }>();

  constructor(private readonly opts: DesktopWorkbenchRemoteOptions) {
    this.server = new EmbeddedWorkbenchHttpServer({
      service: opts.service,
      port: opts.preferredPort ?? 18998,
      pickDirectory: opts.pickDirectory,
      expectedOrigins: opts.expectedOrigins,
    });
  }

  getStatus() {
    return {
      running: Boolean(this.server.url),
      url: this.server.url,
      tunnelConnected: this.tunnelConnected,
      tunnelUnsupported: Boolean(this.tunnelUnsupportedAccountId),
      ...this.opts.service.getRuntimeSummary(),
    };
  }

  notifyLifecycleEvent(ev: WorkbenchLifecycleEvent): void {
    if (!this.tunnelConnected || !this.tunnelClient?.isOpen) return;
    this.sendFrame({
      type: ev.kind,
      id: ev.threadId,
      conversationId: ev.threadId,
      threadId: ev.threadId,
      title: ev.title,
      projectId: ev.projectId,
      projectName: ev.projectName,
      branch: ev.branch,
      engine: ev.engine,
      elapsedSec: ev.elapsedSec,
      latestReply: ev.latestReply,
      approvalId: ev.approvalId,
      approvalTitle: ev.approvalTitle,
      approvalDetail: ev.approvalDetail,
    });
  }

  async start(): Promise<void> {
    if (this.started) {
      this.reconnect();
      return;
    }
    this.started = true;
    await this.opts.service.detectEngines().catch(() => {});
    await this.server.start();
    void this.connectTunnel();
    this.statusTimer = setInterval(() => this.sendStatusFrame('status'), 15_000);
    this.statusTimer.unref?.();
  }

  resetForAccountSwitch(): void {
    for (const r of this.activeHttpReqs.values()) r.destroy();
    this.activeHttpReqs.clear();
    for (const p of this.pendingLocalWs.values()) {
      p.closed = true;
      p.abort();
    }
    this.pendingLocalWs.clear();
    for (const w of this.activeLocalWs.values()) w.close(1000, 'account switch');
    this.activeLocalWs.clear();
    this.server.closeActiveSessions();
  }

  reconnect(): void {
    this.tunnelUnsupportedAccountId = null;
    this.backoffMs = 1_500;
    this.tunnelGen += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.resetForAccountSwitch();
    this.activeTunnel?.abort();
    this.activeTunnel = null;
    this.tunnelClient = null;
    this.tunnelConnected = false;
    if (this.started) {
      void this.connectTunnel();
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    this.tunnelGen += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    for (const r of this.activeHttpReqs.values()) r.destroy();
    this.activeHttpReqs.clear();
    for (const p of this.pendingLocalWs.values()) {
      p.closed = true;
      p.abort();
    }
    this.pendingLocalWs.clear();
    for (const w of this.activeLocalWs.values()) w.close();
    this.activeLocalWs.clear();
    this.activeTunnel?.abort();
    this.activeTunnel = null;
    this.tunnelClient = null;
    this.tunnelConnected = false;
    await this.server.stop();
  }

  private sendFrame(frame: Record<string, unknown>): void {
    if (this.tunnelClient?.isOpen) {
      this.tunnelClient.sendText(JSON.stringify(frame));
    }
  }

  private sendStatusFrame(type: 'hello' | 'status'): void {
    if (!this.tunnelConnected || !this.tunnelClient?.isOpen) return;
    const summary = this.opts.service.getRuntimeSummary();
    const lanIp = detectLanIp();
    this.sendFrame({
      type,
      label: this.opts.label ?? os.hostname(),
      platform: process.platform,
      hubOnline: Boolean(this.server.url) && (summary.engines.codex || summary.engines.claude || summary.engines.agy || summary.engines.acp),
      hubPid: process.pid,
      hubPort: this.server.port || null,
      runningCount: summary.runningCount,
      waitingCount: summary.waitingCount,
      engines: summary.engines,
      lanUrl: lanIp && this.server.port > 0 ? `http://${lanIp}:${this.server.port}/` : null,
      caffeinate: { enabled: false, pid: null, since: null },
    });
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, Math.round(this.backoffMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectTunnel();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async connectTunnel(): Promise<void> {
    if (!this.started) return;
    const gen = ++this.tunnelGen;
    const account = await this.opts.getAccount().catch(() => null);
    if (!this.started || gen !== this.tunnelGen) return;
    if (!account || !account.token) {
      this.scheduleReconnect();
      return;
    }
    const accountKey = account.id ?? account.gatewayUrl;
    if (this.tunnelUnsupportedAccountId === accountKey) return;

    const base = (this.opts.getTailcatBaseUrl?.() || account.gatewayUrl || '').replace(/\/+$/, '');
    if (!base) {
      this.scheduleReconnect();
      return;
    }
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const wsUrl = `${wsBase}/local/plugins/coding-workbench/proxy-tunnel?machineId=${encodeURIComponent(this.opts.machineId)}`;

    this.activeTunnel = connectRawWebSocket({
      url: wsUrl,
      headers: { Authorization: `Bearer ${account.token}` },
      onOpen: (client) => {
        if (gen !== this.tunnelGen) {
          client.close(1000, 'superseded');
          return;
        }
        this.tunnelClient = client;
        this.tunnelConnected = true;
        this.backoffMs = 1_500;
        this.sendStatusFrame('hello');
      },
      onMessage: (data) => {
        if (gen !== this.tunnelGen) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        try {
          this.handleTunnelFrame(msg);
        } catch (err) {
          if (String(msg.type ?? '') === 'http_req') {
            this.sendFrame({
              type: 'http_res_error',
              reqId: String(msg.reqId ?? ''),
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      },
      onUpgradeRejected: (status) => {
        if (gen !== this.tunnelGen) return;
        if (status === 404 || status === 405 || status === 501) {
          this.tunnelUnsupportedAccountId = accountKey;
        }
      },
      onClose: () => {
        if (gen !== this.tunnelGen) return;
        this.tunnelConnected = false;
        this.tunnelClient = null;
        for (const r of this.activeHttpReqs.values()) r.destroy();
        this.activeHttpReqs.clear();
        for (const p of this.pendingLocalWs.values()) {
          p.closed = true;
          p.abort();
        }
        this.pendingLocalWs.clear();
        for (const w of this.activeLocalWs.values()) w.close();
        this.activeLocalWs.clear();
        if (this.tunnelUnsupportedAccountId !== accountKey) {
          this.scheduleReconnect();
        }
      },
      onError: () => {
        // handled by close
      },
    });
  }

  private handleTunnelFrame(msg: Record<string, unknown>): void {
    const type = String(msg.type ?? '');
    if (type === 'http_req') {
      forwardTunnelHttpRequest({
        msg,
        port: this.server.port,
        offlineError: 'Workbench server not started',
        activeHttpReqs: this.activeHttpReqs,
        sendFrame: (frame) => this.sendFrame(frame),
        extraHeaders: { [LOCAL_PROXY_TOKEN_HEADER]: this.server.authToken },
      });
      return;
    }

    if (type === 'http_abort') {
      const reqId = String(msg.reqId ?? '');
      const r = this.activeHttpReqs.get(reqId);
      if (r) {
        this.activeHttpReqs.delete(reqId);
        r.destroy();
      }
      return;
    }

    if (type === 'ws_open') {
      const wsId = String(msg.wsId ?? '');
      const wsPath = String(msg.path ?? '/');
      if (!isValidTunnelPath(wsPath)) {
        this.sendFrame({ type: 'ws_close', wsId, code: 1008, reason: 'Invalid WebSocket path' });
        return;
      }
      if (!this.server.port) {
        this.sendFrame({ type: 'ws_close', wsId, code: 1011, reason: 'Workbench server offline' });
        return;
      }
      const prevPending = this.pendingLocalWs.get(wsId);
      if (prevPending) {
        prevPending.closed = true;
        this.pendingLocalWs.delete(wsId);
        prevPending.abort();
      }
      const prevActive = this.activeLocalWs.get(wsId);
      if (prevActive) {
        this.activeLocalWs.delete(wsId);
        prevActive.close(1000, 'superseded');
      }
      const pending = { abort: () => {}, closed: false };
      this.pendingLocalWs.set(wsId, pending);
      let openedWs: RawWsClient | null = null;
      try {
        const handle = connectRawWebSocket({
          url: `ws://127.0.0.1:${this.server.port}${wsPath}`,
          headers: { [LOCAL_PROXY_TOKEN_HEADER]: this.server.authToken },
          onOpen: (localWs) => {
            if (this.pendingLocalWs.get(wsId) === pending) {
              this.pendingLocalWs.delete(wsId);
            }
            if (pending.closed) {
              localWs.close(1000, 'closed before open');
              return;
            }
            openedWs = localWs;
            this.activeLocalWs.set(wsId, localWs);
            this.sendFrame({ type: 'ws_open', wsId });
          },
          onMessage: (data, isBinary) => {
            this.sendFrame({ type: 'ws_msg', wsId, isBinary, data: data.toString('base64') });
          },
          onClose: (code, reason) => {
            if (this.pendingLocalWs.get(wsId) === pending) {
              this.pendingLocalWs.delete(wsId);
            }
            if (openedWs && this.activeLocalWs.get(wsId) === openedWs) {
              this.activeLocalWs.delete(wsId);
            }
            if (!pending.closed) {
              pending.closed = true;
              this.sendFrame({ type: 'ws_close', wsId, code, reason });
            }
          },
          onError: () => {
            if (this.pendingLocalWs.get(wsId) === pending) {
              this.pendingLocalWs.delete(wsId);
            }
            if (openedWs && this.activeLocalWs.get(wsId) === openedWs) {
              this.activeLocalWs.delete(wsId);
            }
            if (!pending.closed) {
              pending.closed = true;
              this.sendFrame({ type: 'ws_close', wsId, code: 1011, reason: 'local ws error' });
            }
          },
        });
        pending.abort = handle.abort;
      } catch (err) {
        if (this.pendingLocalWs.get(wsId) === pending) {
          this.pendingLocalWs.delete(wsId);
        }
        if (!pending.closed) {
          pending.closed = true;
          this.sendFrame({
            type: 'ws_close',
            wsId,
            code: 1011,
            reason: err instanceof Error ? err.message : 'local ws error',
          });
        }
      }
      return;
    }

    if (type === 'ws_msg') {
      const wsId = String(msg.wsId ?? '');
      const localWs = this.activeLocalWs.get(wsId);
      if (!localWs) return;
      const buf = typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : Buffer.alloc(0);
      if (msg.isBinary) localWs.sendBinary(buf);
      else localWs.sendText(buf.toString('utf8'));
      return;
    }

    if (type === 'ws_close') {
      const wsId = String(msg.wsId ?? '');
      const pending = this.pendingLocalWs.get(wsId);
      if (pending) {
        pending.closed = true;
        this.pendingLocalWs.delete(wsId);
        pending.abort();
      }
      const localWs = this.activeLocalWs.get(wsId);
      if (localWs) {
        this.activeLocalWs.delete(wsId);
        localWs.close(typeof msg.code === 'number' ? msg.code : 1000, typeof msg.reason === 'string' ? msg.reason : '');
      }
    }
  }
}
