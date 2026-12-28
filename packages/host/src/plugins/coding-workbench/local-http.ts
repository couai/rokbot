import http from 'node:http';
import { CodingWorkbenchService } from './index.js';
import type { AcpMcpInjectionConfig } from './acp-client.js';
import type { WorkbenchApprovalDecision, WorkbenchEngineId, WorkbenchPermissionMode } from './types.js';
import { buildWorkbenchUiHtml } from './workbench-ui-html.js';

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy(new Error('Body too large'));
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Admin-only Host-local HTTP + SSE Coding Workbench proxy mirroring `agy-remote`'s `localProxy`.
 * Lazily starts on `127.0.0.1` ephemeral port when an admin opens `/plugins/coding-workbench/`
 * with no Desktop tunnel connected (or explicitly picks `host-local`).
 */
export class HostLocalWorkbenchProxy {
  readonly service: CodingWorkbenchService;
  private server: http.Server | null = null;
  private boundPort = 0;
  private startPromise: Promise<string> | null = null;
  private readonly sseClients = new Set<http.ServerResponse>();

  constructor(
    dataDir: string,
    opts?: { getMcpInjectionConfig?: () => Promise<AcpMcpInjectionConfig | null> },
  ) {
    this.service = new CodingWorkbenchService(
      dataDir,
      (event) => {
        const payload = `data: ${JSON.stringify(event)}\n\n`;
        for (const client of [...this.sseClients]) {
          try {
            client.write(payload);
          } catch {
            this.sseClients.delete(client);
          }
        }
      },
      { getMcpInjectionConfig: opts?.getMcpInjectionConfig },
    );
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string | null {
    if (!this.server || this.boundPort <= 0) return null;
    return `http://127.0.0.1:${this.boundPort}`;
  }

  async getSummary(): Promise<{
    engines: { codex: boolean; claude: boolean; agy: boolean; acp: boolean };
    runningCount: number;
    waitingCount: number;
  }> {
    const snap = await this.service.getSnapshot();
    const codex = snap.engines.some((e) => e.id === 'codex' && e.available);
    const claude = snap.engines.some((e) => e.id === 'claude' && e.available);
    const agy = snap.engines.some((e) => e.id === 'agy' && e.available);
    const acp = snap.engines.some((e) => e.id === 'acp' && e.available);
    const runningCount = snap.threads.filter((t) => t.status === 'running').length;
    const waitingCount = snap.threads.filter((t) => t.status === 'awaiting_approval').length;
    return { engines: { codex, claude, agy, acp }, runningCount, waitingCount };
  }

  async hasAnyEngine(): Promise<boolean> {
    const engines = await this.service.detectEngines();
    return engines.some((e) => e.available);
  }

  async start(): Promise<string> {
    if (this.url) return this.url;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<string> {
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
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

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : 0;
    this.server = server;
    return `http://127.0.0.1:${this.boundPort}`;
  }

  async stop(): Promise<void> {
    for (const res of [...this.sseClients]) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.service.dispose();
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

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const hostHdr = req.headers.host;
    if (hostHdr && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHdr.trim())) {
      sendJson(res, 403, { ok: false, error: 'Forbidden Host header' });
      return;
    }
    const originHdr = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHdr && originHdr !== 'null' && !originHdr.startsWith('file://') && !originHdr.startsWith('app://')) {
      try {
        const parsedOrigin = new URL(originHdr);
        const h = parsedOrigin.hostname.toLowerCase();
        if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') {
          sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin request' });
          return;
        }
      } catch {
        sendJson(res, 403, { ok: false, error: 'Forbidden Origin header' });
        return;
      }
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    if (pathname === '/api/health' || pathname === '/__wb_health') {
      const engines = await this.service.detectEngines();
      const summary = await this.getSummary();
      sendJson(res, 200, {
        ok: true,
        version: '2.0.0-host-local',
        ...summary,
        engineDetails: engines.map((e) => ({
          id: e.id,
          name: e.name,
          available: e.available,
          executable: e.executable,
        })),
      });
      return;
    }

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

    if (pathname === '/api/snapshot' && method === 'GET') {
      sendJson(res, 200, await this.service.getSnapshot());
      return;
    }

    if (pathname === '/api/engines/detect' && method === 'POST') {
      const body = await readJsonBody(req);
      const engines = await this.service.detectEngines(body.force !== false);
      sendJson(res, 200, { ok: true, engines });
      return;
    }

    if (pathname === '/api/fs/list' && method === 'GET') {
      const dir = u.searchParams.get('path') || undefined;
      sendJson(res, 200, await this.service.browseDirectory(dir));
      return;
    }

    if (pathname === '/api/projects' && method === 'GET') {
      const snap = await this.service.getSnapshot();
      sendJson(res, 200, { ok: true, projects: snap.projects });
      return;
    }

    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readJsonBody(req);
      const project = await this.service.addProject(String(body.path ?? body.dirPath ?? ''));
      sendJson(res, 201, { ok: true, project });
      return;
    }

    if (pathname === '/api/projects/pick' && method === 'POST') {
      sendJson(res, 501, { ok: false, error: 'Native picker unavailable on Host' });
      return;
    }

    const projItemMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projItemMatch && method === 'DELETE') {
      await this.service.removeProject(decodeURIComponent(projItemMatch[1]!));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/threads' && method === 'GET') {
      const snap = await this.service.getSnapshot();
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
      const thread = await this.service.createThread({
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
        await this.service.sendTurn({
          threadId,
          prompt: String(body.prompt ?? ''),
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
        await this.service.interruptThread(threadId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === 'diff' && method === 'GET') {
        const files = await this.service.getDiff(threadId);
        sendJson(res, 200, { ok: true, files });
        return;
      }
      if (action === 'discard' && method === 'POST') {
        const body = await readJsonBody(req);
        const files = await this.service.discardFile(threadId, String(body.filePath ?? ''));
        sendJson(res, 200, { ok: true, files });
        return;
      }
      if (action === 'commit' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await this.service.commit(threadId, String(body.message ?? ''));
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (action === 'command' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await this.service.runCommand(threadId, String(body.command ?? ''));
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
    }

    const threadItemMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
    if (threadItemMatch && method === 'DELETE') {
      await this.service.deleteThread(decodeURIComponent(threadItemMatch[1]!));
      sendJson(res, 200, { ok: true });
      return;
    }

    const approvalMatch = /^\/api\/approvals\/([^/]+)(?:\/respond)?$/.exec(pathname);
    if (approvalMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const decision = String(body.decision ?? 'decline') as WorkbenchApprovalDecision;
      const ok = this.service.resolveApproval(decodeURIComponent(approvalMatch[1]!), decision);
      sendJson(res, 200, { ok });
      return;
    }

    if (pathname === '/' || pathname.startsWith('/c/')) {
      const threadId = pathname.startsWith('/c/') ? decodeURIComponent(pathname.slice(3)) : '';
      const langParam = u.searchParams.get('lang') === 'en' ? 'en' : 'zh';
      const html = buildWorkbenchUiHtml({ initialThreadId: threadId, defaultLang: langParam });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
  }
}
