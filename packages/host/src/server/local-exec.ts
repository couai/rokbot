import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import { badRequest, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import { uuid } from '../util/ids.js';

/**
 * Cleanroom Local-Exec & Desktop-Capabilities SSE Bridge (`/local/exec/*`).
 *
 * Allows authenticated desktop companion shells to register local execution
 * capabilities, hold a persistent SSE stream receiving execution requests,
 * and post results back with timeout & cancellation support.
 */

export interface DesktopCapabilityNode {
  nodeId: string;
  userId: string;
  deviceId: string | null;
  label: string;
  platform: string;
  capabilities: string[];
  cwd?: string;
  connected: boolean;
  lastHeartbeatMs: number;
}

interface PendingExecRequest {
  requestId: string;
  nodeId: string;
  userId: string;
  resolve: (result: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

function nodeKey(userId: string, nodeId: string): string {
  return `${userId}::${nodeId}`;
}

export class LocalExecBridge {
  private readonly streams = new Map<string, { nodeId: string; userId: string; res: ServerResponse; heartbeat: ReturnType<typeof setInterval> }>();
  private readonly nodes = new Map<string, DesktopCapabilityNode>();
  private readonly pending = new Map<string, PendingExecRequest>();

  registerCapabilities(
    userId: string,
    deviceId: string | null,
    input: { nodeId?: string; label?: string; platform?: string; capabilities?: string[]; cwd?: string },
  ): DesktopCapabilityNode {
    const nodeId = input.nodeId?.trim() || deviceId || `node-${uuid().slice(0, 8)}`;
    const key = nodeKey(userId, nodeId);
    const node: DesktopCapabilityNode = {
      nodeId,
      userId,
      deviceId,
      label: input.label?.trim() || 'Desktop Node',
      platform: input.platform?.trim() || 'desktop',
      capabilities: Array.isArray(input.capabilities) ? input.capabilities.map(String) : ['shell', 'fs'],
      ...(input.cwd ? { cwd: input.cwd } : {}),
      connected: this.streams.has(key),
      lastHeartbeatMs: Date.now(),
    };
    this.nodes.set(key, node);
    return node;
  }

  listNodes(userId: string): DesktopCapabilityNode[] {
    return [...this.nodes.values()]
      .filter((n) => n.userId === userId)
      .map((n) => ({ ...n, connected: this.streams.has(nodeKey(userId, n.nodeId)) }));
  }

  subscribeStream(res: ServerResponse, userId: string, nodeId: string): void {
    const key = nodeKey(userId, nodeId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    const existing = this.streams.get(key);
    if (existing) {
      clearInterval(existing.heartbeat);
      existing.res.end();
    }
    const existingNode = this.nodes.get(key);
    if (existingNode) {
      existingNode.connected = true;
      existingNode.lastHeartbeatMs = Date.now();
    } else {
      this.registerCapabilities(userId, null, { nodeId });
    }
    res.write(`event: ready\ndata: ${JSON.stringify({ nodeId, connectedAtMs: Date.now() })}\n\n`);
    const heartbeat = setInterval(() => {
      try {
        res.write(`: keepalive ${Date.now()}\n\n`);
        const nd = this.nodes.get(key);
        if (nd) nd.lastHeartbeatMs = Date.now();
      } catch {
        clearInterval(heartbeat);
      }
    }, 20_000);
    heartbeat.unref?.();
    this.streams.set(key, { nodeId, userId, res, heartbeat });
    res.on('close', () => {
      const cur = this.streams.get(key);
      if (cur?.res === res) {
        clearInterval(cur.heartbeat);
        this.streams.delete(key);
        const nd = this.nodes.get(key);
        if (nd) nd.connected = false;
      }
    });
  }

  async dispatchExec(params: {
    userId: string;
    nodeId?: string;
    command: string;
    cwd?: string;
    timeoutMs?: number;
  }): Promise<Record<string, unknown>> {
    const targetNodeId =
      params.nodeId?.trim() ||
      [...this.streams.values()].find((s) => s.userId === params.userId)?.nodeId;
    if (!targetNodeId) {
      throw notFound('no connected local-exec desktop node for user');
    }
    const stream = this.streams.get(nodeKey(params.userId, targetNodeId));
    if (!stream || stream.userId !== params.userId) {
      throw notFound(`local-exec node offline: ${targetNodeId}`);
    }

    const requestId = `lex-${uuid().slice(0, 12)}`;
    const timeoutMs = Math.max(500, Math.min(120_000, params.timeoutMs ?? 15_000));

    return await new Promise<Record<string, unknown>>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        try {
          stream.res.write(`event: cancel\ndata: ${JSON.stringify({ requestId, reason: 'timeout' })}\n\n`);
        } catch {
          // ignore
        }
        resolve({ ok: false, requestId, timedOut: true, error: `local-exec timeout after ${timeoutMs}ms` });
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(requestId, {
        requestId,
        nodeId: targetNodeId,
        userId: params.userId,
        resolve,
        timer,
      });

      stream.res.write(
        `event: exec\ndata: ${JSON.stringify({
          requestId,
          command: params.command,
          ...(params.cwd ? { cwd: params.cwd } : {}),
          timeoutMs,
        })}\n\n`,
      );
    });
  }

  submitResult(
    userId: string,
    payload: { requestId: string; ok?: boolean; exitCode?: number; stdout?: string; stderr?: string; error?: string },
  ): boolean {
    const req = this.pending.get(payload.requestId);
    if (!req || req.userId !== userId) return false;
    clearTimeout(req.timer);
    this.pending.delete(payload.requestId);
    req.resolve({
      ok: payload.ok ?? (payload.exitCode === 0 || payload.exitCode === undefined),
      requestId: payload.requestId,
      nodeId: req.nodeId,
      exitCode: payload.exitCode ?? 0,
      stdout: payload.stdout ?? '',
      stderr: payload.stderr ?? '',
      ...(payload.error ? { error: payload.error } : {}),
    });
    return true;
  }

  closeAll(): void {
    for (const s of this.streams.values()) {
      clearInterval(s.heartbeat);
      try {
        s.res.end();
      } catch {
        // ignore
      }
    }
    this.streams.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, requestId: p.requestId, error: 'server shutting down' });
    }
    this.pending.clear();
  }
}

export async function handleLocalExecRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  bridge: LocalExecBridge,
  authService: AuthService,
): Promise<boolean> {
  void authService;
  const pathname = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();
  if (
    pathname.startsWith('/local/exec/') &&
    (auth.device?.platform === 'harmonyos' || auth.device?.clientKind === 'harmonyos')
  ) {
    throw forbidden('desktop capability required');
  }

  if (pathname === '/local/exec/nodes' && method === 'GET') {
    sendJson(res, 200, { ok: true, nodes: bridge.listNodes(auth.user.id) });
    return true;
  }

  if (pathname === '/local/exec/capabilities' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const node = bridge.registerCapabilities(auth.user.id, auth.device?.id ?? null, {
      nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined,
      label: typeof body.label === 'string' ? body.label : undefined,
      platform: typeof body.platform === 'string' ? body.platform : undefined,
      capabilities: Array.isArray(body.capabilities) ? body.capabilities.map(String) : undefined,
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
    });
    sendJson(res, 200, { ok: true, node });
    return true;
  }

  if (pathname === '/local/exec/stream' && method === 'GET') {
    const nodeId = url.searchParams.get('nodeId') || auth.device?.id || `node-${auth.user.id.slice(0, 6)}`;
    bridge.subscribeStream(res, auth.user.id, nodeId);
    return true;
  }

  if (pathname === '/local/exec/dispatch' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const command = typeof body.command === 'string' ? body.command : '';
    if (!command.trim()) throw badRequest('command is required');
    const result = await bridge.dispatchExec({
      userId: auth.user.id,
      nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined,
      command,
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/exec/result' && method === 'POST') {
    const body = (await readJson(req, 2 * 1024 * 1024)) as Record<string, unknown>;
    const requestId = typeof body.requestId === 'string' ? body.requestId : '';
    if (!requestId) throw badRequest('requestId is required');
    const accepted = bridge.submitResult(auth.user.id, {
      requestId,
      ok: typeof body.ok === 'boolean' ? body.ok : undefined,
      exitCode: typeof body.exitCode === 'number' ? body.exitCode : undefined,
      stdout: typeof body.stdout === 'string' ? body.stdout : undefined,
      stderr: typeof body.stderr === 'string' ? body.stderr : undefined,
      error: typeof body.error === 'string' ? body.error : undefined,
    });
    if (!accepted) throw notFound(`pending local-exec request not found: ${requestId}`);
    sendJson(res, 200, { ok: true, requestId });
    return true;
  }

  return false;
}
