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

const MAX_NODE_ID_LEN = 128;
const DEFAULT_MAX_NODES = 256;
const DEFAULT_NODE_STALE_TTL_MS = 24 * 60 * 60 * 1000;

function nodeKey(userId: string, nodeId: string): string {
  return `${userId}::${nodeId}`;
}

function normalizeNodeId(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  const base = trimmed || fallback;
  return base.slice(0, MAX_NODE_ID_LEN);
}

export class LocalExecBridge {
  private readonly streams = new Map<string, { nodeId: string; userId: string; res: ServerResponse; heartbeat: ReturnType<typeof setInterval> }>();
  private readonly nodes = new Map<string, DesktopCapabilityNode>();
  private readonly pending = new Map<string, PendingExecRequest>();
  private readonly maxNodes: number;
  private readonly staleTtlMs: number;

  constructor(opts: { maxNodes?: number; staleTtlMs?: number } = {}) {
    this.maxNodes = Math.max(1, opts.maxNodes ?? DEFAULT_MAX_NODES);
    this.staleTtlMs = Math.max(1000, opts.staleTtlMs ?? DEFAULT_NODE_STALE_TTL_MS);
  }

  private cleanupStream(key: string, expectedRes?: ServerResponse): void {
    const cur = this.streams.get(key);
    if (!cur || (expectedRes && cur.res !== expectedRes)) return;
    clearInterval(cur.heartbeat);
    this.streams.delete(key);
    const nd = this.nodes.get(key);
    if (nd) nd.connected = false;
  }

  private pruneNodes(now = Date.now()): void {
    for (const [k, node] of this.nodes) {
      if (!this.streams.has(k) && now - node.lastHeartbeatMs > this.staleTtlMs) {
        this.nodes.delete(k);
      }
    }
    if (this.nodes.size <= this.maxNodes) return;
    for (const k of this.nodes.keys()) {
      if (this.nodes.size <= this.maxNodes) break;
      if (!this.streams.has(k)) {
        this.nodes.delete(k);
      }
    }
    while (this.nodes.size > this.maxNodes) {
      const oldestKey = this.nodes.keys().next().value;
      if (!oldestKey) break;
      const stream = this.streams.get(oldestKey);
      if (stream) {
        clearInterval(stream.heartbeat);
        this.streams.delete(oldestKey);
        try {
          stream.res.end();
        } catch {
          // ignore
        }
      }
      this.nodes.delete(oldestKey);
    }
  }

  private touchNode(key: string, node: DesktopCapabilityNode): void {
    this.nodes.delete(key);
    this.nodes.set(key, node);
    this.pruneNodes(node.lastHeartbeatMs);
  }

  registerCapabilities(
    userId: string,
    deviceId: string | null,
    input: { nodeId?: string; label?: string; platform?: string; capabilities?: string[]; cwd?: string },
  ): DesktopCapabilityNode {
    const nodeId = normalizeNodeId(input.nodeId, deviceId?.trim() || `node-${uuid().slice(0, 8)}`);
    const key = nodeKey(userId, nodeId);
    const node: DesktopCapabilityNode = {
      nodeId,
      userId,
      deviceId,
      label: (input.label?.trim() || 'Desktop Node').slice(0, 128),
      platform: (input.platform?.trim() || 'desktop').slice(0, 64),
      capabilities: Array.isArray(input.capabilities)
        ? input.capabilities.slice(0, 32).map((c) => String(c).slice(0, 64))
        : ['shell', 'fs'],
      ...(input.cwd ? { cwd: input.cwd.slice(0, 1024) } : {}),
      connected: this.streams.has(key),
      lastHeartbeatMs: Date.now(),
    };
    this.touchNode(key, node);
    return node;
  }

  listNodes(userId: string): DesktopCapabilityNode[] {
    this.pruneNodes();
    return [...this.nodes.values()]
      .filter((n) => n.userId === userId)
      .map((n) => ({ ...n, connected: this.streams.has(nodeKey(userId, n.nodeId)) }));
  }

  subscribeStream(res: ServerResponse, userId: string, rawNodeId: string): void {
    const nodeId = normalizeNodeId(rawNodeId, `node-${userId.slice(0, 6)}`);
    const key = nodeKey(userId, nodeId);
    if (res.writableEnded || res.destroyed) return;

    const existing = this.streams.get(key);
    if (existing) {
      clearInterval(existing.heartbeat);
      this.streams.delete(key);
      try {
        existing.res.end();
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    const existingNode = this.nodes.get(key);
    if (existingNode) {
      existingNode.connected = true;
      existingNode.lastHeartbeatMs = now;
      this.touchNode(key, existingNode);
    } else {
      this.registerCapabilities(userId, null, { nodeId });
      const created = this.nodes.get(key);
      if (created) created.connected = true;
    }

    const onEndOrError = () => this.cleanupStream(key, res);
    res.on('close', onEndOrError);
    res.on('error', onEndOrError);

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ nodeId, connectedAtMs: now })}\n\n`);
    } catch {
      const nd = this.nodes.get(key);
      if (nd) nd.connected = false;
      return;
    }

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        this.cleanupStream(key, res);
        return;
      }
      try {
        res.write(`: keepalive ${Date.now()}\n\n`);
        const nd = this.nodes.get(key);
        if (nd) {
          nd.lastHeartbeatMs = Date.now();
          this.touchNode(key, nd);
        }
      } catch {
        this.cleanupStream(key, res);
      }
    }, 20_000);
    heartbeat.unref?.();
    this.streams.set(key, { nodeId, userId, res, heartbeat });
  }

  async dispatchExec(params: {
    userId: string;
    nodeId?: string;
    command: string;
    cwd?: string;
    timeoutMs?: number;
  }): Promise<Record<string, unknown>> {
    const requestedNodeId = params.nodeId?.trim();
    const targetNodeId = requestedNodeId
      ? requestedNodeId.slice(0, MAX_NODE_ID_LEN)
      : [...this.streams.values()].find((s) => s.userId === params.userId)?.nodeId;
    if (!targetNodeId) {
      throw notFound('no connected local-exec desktop node for user');
    }
    const key = nodeKey(params.userId, targetNodeId);
    const stream = this.streams.get(key);
    if (!stream || stream.userId !== params.userId) {
      throw notFound(`local-exec node offline: ${targetNodeId}`);
    }
    if (stream.res.writableEnded || stream.res.destroyed) {
      this.cleanupStream(key, stream.res);
      throw notFound(`local-exec node offline: ${targetNodeId}`);
    }

    const requestId = `lex-${uuid().slice(0, 12)}`;
    const timeoutMs = Math.max(500, Math.min(120_000, params.timeoutMs ?? 15_000));

    return await new Promise<Record<string, unknown>>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        if (!stream.res.writableEnded && !stream.res.destroyed) {
          try {
            stream.res.write(`event: cancel\ndata: ${JSON.stringify({ requestId, reason: 'timeout' })}\n\n`);
          } catch {
            // ignore
          }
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

      try {
        stream.res.write(
          `event: exec\ndata: ${JSON.stringify({
            requestId,
            command: params.command,
            ...(params.cwd ? { cwd: params.cwd } : {}),
            timeoutMs,
          })}\n\n`,
        );
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        this.cleanupStream(key, stream.res);
        resolve({
          ok: false,
          requestId,
          error: `local-exec stream write failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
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
