import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AuthContext } from '../auth/service.js';

export interface AgyTailcatRelayConfig {
  relay?: string;
  derpMapURL?: string;
}

export interface AgyTunnelMachineInfo {
  machineId: string;
  userId: string;
  label: string;
  platform: string;
  hubOnline: boolean;
  hubPid: number | null;
  hubPort: number | null;
  runningCount: number;
  waitingCount?: number;
  engines?: { codex?: boolean; claude?: boolean };
  tailcatLink: string | null;
  lanUrl: string | null;
  caffeinate: { enabled: boolean; pid: number | null; since: number | null };
  connectedAtMs: number;
  lastHeartbeatMs: number;
}

export interface AgyTunnelHttpResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: Buffer;
}

interface PendingHttpEntry {
  status: number;
  headers: Record<string, string | string[]>;
  chunks: Buffer[];
  bufferedBytes: number;
  maxBufferedBytes: number;
  streaming: boolean;
  res?: ServerResponse;
  onChunk?: (chunk: Buffer) => void;
  onResponseStart?: (status: number, headers: Record<string, string | string[]>) => void;
  resetTimer?: () => void;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingWsEntry {
  clientWs: WebSocket;
  opened: boolean;
  pendingOut: Array<{ data: Buffer; isBinary: boolean }>;
  pendingOutBytes: number;
  heartbeatTimer?: ReturnType<typeof setInterval>;
}

const LONG_LIVED_STREAM_TIMEOUT_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_TUNNEL_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_WS_PENDING_OUT_BYTES = 16 * 1024 * 1024;

function headerValueToString(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return val.join(', ').toLowerCase();
  return typeof val === 'string' ? val.toLowerCase() : '';
}

function isLongLivedStreamRequest(
  reqPath: string,
  reqHeaders: Record<string, string | string[] | undefined>,
): boolean {
  const basePath = reqPath.split('?')[0];
  if (basePath === '/__agy_events' || basePath === '/__wb_events' || basePath === '/api/events') return true;
  const accept = headerValueToString(reqHeaders['accept'] ?? reqHeaders['Accept']);
  if (accept.includes('text/event-stream')) return true;
  const ct = headerValueToString(reqHeaders['content-type'] ?? reqHeaders['Content-Type']);
  if (ct.includes('application/connect+') || ct.includes('application/grpc')) return true;
  return false;
}

function isLongLivedStreamResponse(
  resHeaders: Record<string, string | string[]>,
  streaming: boolean,
): boolean {
  const ct = headerValueToString(resHeaders['content-type'] ?? resHeaders['Content-Type']);
  if (
    ct.includes('text/event-stream') ||
    ct.includes('application/connect+') ||
    ct.includes('application/grpc') ||
    ct.includes('application/x-ndjson')
  ) {
    return true;
  }
  const cl = resHeaders['content-length'] ?? resHeaders['Content-Length'];
  if (streaming && cl === undefined) return true;
  return false;
}

export interface AgyTunnelSession {
  info: AgyTunnelMachineInfo;
  ws: WebSocket;
  pendingHttp: Map<string, PendingHttpEntry>;
  pendingWs: Map<string, PendingWsEntry>;
  heartbeatTimer: ReturnType<typeof setInterval>;
}

export interface AgyTunnelHttpOptions {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body?: Buffer;
  timeoutMs?: number;
  maxBufferedBytes?: number;
  signal?: AbortSignal;
  streamTo?: ServerResponse;
  onResponse?: (status: number, headers: Record<string, string | string[]>) => void;
  onChunk?: (chunk: Buffer) => void;
  sanitizeStreamHeaders?: (status: number, headers: Record<string, string | string[]>) => Record<string, string | string[]>;
  rewriteResponse?: (status: number, headers: Record<string, string | string[]>, body: Buffer) => {
    headers: Record<string, string | string[]>;
    body: Buffer;
  };
  shouldStream?: (status: number, headers: Record<string, string | string[]>) => boolean;
}

function sanitizeWsCloseCode(code: unknown): number {
  if (typeof code !== 'number' || !Number.isInteger(code)) return 1000;
  if (code === 1000) return 1000;
  if (code >= 3000 && code <= 4999) return code;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return code;
  return 1000;
}

function sendJsonFrame(ws: WebSocket, msg: Record<string, unknown>): boolean {
  if (ws.readyState !== ws.OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

export function isTailcatLink(raw: string | null | undefined): boolean {
  const s = String(raw ?? '').trim();
  return /^tailcat:\/\/connect\/tc[A-Za-z0-9_-]{30,16384}(?:\?port=\d{1,5})?$/i.test(s);
}

export interface AgyTunnelTaskDoneInfo {
  id?: string;
  conversationId?: string;
  threadId?: string;
  title?: string;
  elapsedSec?: number;
  projectId?: string;
  projectName?: string;
  workspace?: string;
  branch?: string;
  engine?: string;
  latestReply?: string;
  approvalId?: string;
  approvalTitle?: string;
  approvalDetail?: string;
}

export class AgyTunnelHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  private readonly sessions = new Map<string, AgyTunnelSession>();
  private onTaskDoneCallback?: (userId: string, machineId: string, info: AgyTunnelTaskDoneInfo) => void;
  private onWaitingForUserCallback?: (userId: string, machineId: string, info: AgyTunnelTaskDoneInfo) => void;
  private onSessionConnectCallback?: (session: AgyTunnelSession) => void;
  private getRelayConfig?: () => AgyTailcatRelayConfig;

  setRelayConfigProvider(fn: () => AgyTailcatRelayConfig): void {
    this.getRelayConfig = fn;
  }

  setTaskDoneHandler(
    cb: (userId: string, machineId: string, info: AgyTunnelTaskDoneInfo) => void,
  ): void {
    this.onTaskDoneCallback = cb;
  }

  setWaitingForUserHandler(
    cb: (userId: string, machineId: string, info: AgyTunnelTaskDoneInfo) => void,
  ): void {
    this.onWaitingForUserCallback = cb;
  }

  setSessionConnectHandler(cb: (session: AgyTunnelSession) => void): void {
    this.onSessionConnectCallback = cb;
  }

  private sessionKey(userId: string, machineId: string): string {
    return `${userId}::${machineId}`;
  }

  handleDesktopUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    auth: AuthContext,
  ): void {
    const machineId =
      url.searchParams.get('machineId')?.trim() ||
      auth.device?.id ||
      `desk-${crypto.randomUUID().slice(0, 8)}`;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.registerSession(auth.user.id, machineId, ws);
    });
  }

  private registerSession(userId: string, machineId: string, ws: WebSocket): void {
    const key = this.sessionKey(userId, machineId);
    const prev = this.sessions.get(key);
    if (prev && prev.ws !== ws) {
      this.teardownSession(key, prev);
      try {
        prev.ws.close(1000, 'replaced');
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    const info: AgyTunnelMachineInfo = {
      machineId,
      userId,
      label: machineId,
      platform: 'desktop',
      hubOnline: false,
      hubPid: null,
      hubPort: null,
      runningCount: 0,
      tailcatLink: null,
      lanUrl: null,
      caffeinate: { enabled: false, pid: null, since: null },
      connectedAtMs: now,
      lastHeartbeatMs: now,
    };

    const heartbeatTimer = setInterval(() => {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }
    }, 20_000);
    heartbeatTimer.unref?.();

    const session: AgyTunnelSession = {
      info,
      ws,
      pendingHttp: new Map(),
      pendingWs: new Map(),
      heartbeatTimer,
    };
    this.sessions.set(key, session);

    ws.on('pong', () => {
      session.info.lastHeartbeatMs = Date.now();
    });

    ws.on('message', (raw) => {
      session.info.lastHeartbeatMs = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleIncomingFrame(session, msg);
    });

    ws.on('close', () => {
      if (this.sessions.get(key) === session) {
        this.teardownSession(key, session);
      }
    });

    ws.on('error', () => {
      if (this.sessions.get(key) === session) {
        this.teardownSession(key, session);
      }
    });

    const relayCfg = this.getRelayConfig?.() ?? {};
    const tailcatRelay = typeof relayCfg.relay === 'string' ? relayCfg.relay.trim() : '';
    const tailcatDerpMapUrl = typeof relayCfg.derpMapURL === 'string' ? relayCfg.derpMapURL.trim() : '';
    sendJsonFrame(ws, {
      type: 'welcome',
      machineId,
      connectedAtMs: now,
      ...(tailcatRelay ? { tailcatRelay } : {}),
      ...(tailcatDerpMapUrl ? { tailcatDerpMapUrl } : {}),
    });
    this.onSessionConnectCallback?.(session);
  }

  private teardownSession(key: string, session: AgyTunnelSession): void {
    this.sessions.delete(key);
    clearInterval(session.heartbeatTimer);
    for (const entry of session.pendingHttp.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('AGY desktop tunnel disconnected'));
    }
    session.pendingHttp.clear();
    for (const entry of session.pendingWs.values()) {
      if (entry.heartbeatTimer) {
        clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = undefined;
      }
      try {
        entry.clientWs.close(1011, 'desktop tunnel closed');
      } catch {
        // ignore
      }
    }
    session.pendingWs.clear();
  }

  private handleIncomingFrame(session: AgyTunnelSession, msg: Record<string, unknown>): void {
    const type = String(msg.type ?? '');
    if (type === 'hello' || type === 'status') {
      if (typeof msg.label === 'string' && msg.label.trim()) session.info.label = msg.label.trim();
      if (typeof msg.platform === 'string' && msg.platform.trim()) session.info.platform = msg.platform.trim();
      if (typeof msg.hubOnline === 'boolean') session.info.hubOnline = msg.hubOnline;
      if (typeof msg.hubPid === 'number' || msg.hubPid === null) session.info.hubPid = msg.hubPid as number | null;
      if (typeof msg.hubPort === 'number' || msg.hubPort === null) session.info.hubPort = msg.hubPort as number | null;
      if (typeof msg.runningCount === 'number') session.info.runningCount = msg.runningCount;
      if (typeof msg.waitingCount === 'number') session.info.waitingCount = msg.waitingCount;
      if (msg.engines && typeof msg.engines === 'object') {
        const eng = msg.engines as Record<string, unknown>;
        session.info.engines = {
          codex: typeof eng.codex === 'boolean' ? eng.codex : undefined,
          claude: typeof eng.claude === 'boolean' ? eng.claude : undefined,
        };
      }
      if (typeof msg.tailcatLink === 'string' && isTailcatLink(msg.tailcatLink)) {
        session.info.tailcatLink = msg.tailcatLink.trim();
      } else if (msg.tailcatLink === null) {
        session.info.tailcatLink = null;
      }
      if (typeof msg.lanUrl === 'string' || msg.lanUrl === null) session.info.lanUrl = msg.lanUrl as string | null;
      if (msg.caffeinate && typeof msg.caffeinate === 'object') {
        const c = msg.caffeinate as Record<string, unknown>;
        session.info.caffeinate = {
          enabled: Boolean(c.enabled),
          pid: typeof c.pid === 'number' ? c.pid : null,
          since: typeof c.since === 'number' ? c.since : null,
        };
      }
      return;
    }

    if (type === 'task_done' || type === 'waiting_for_user') {
      const payload: AgyTunnelTaskDoneInfo = {
        id: typeof msg.id === 'string' ? msg.id : (typeof msg.threadId === 'string' ? msg.threadId : undefined),
        conversationId:
          typeof msg.conversationId === 'string'
            ? msg.conversationId
            : typeof msg.threadId === 'string'
              ? msg.threadId
              : undefined,
        threadId: typeof msg.threadId === 'string' ? msg.threadId : undefined,
        title: typeof msg.title === 'string' ? msg.title : undefined,
        elapsedSec: typeof msg.elapsedSec === 'number' ? msg.elapsedSec : undefined,
        projectId: typeof msg.projectId === 'string' ? msg.projectId : undefined,
        projectName: typeof msg.projectName === 'string' ? msg.projectName : undefined,
        workspace: typeof msg.workspace === 'string' ? msg.workspace : undefined,
        branch: typeof msg.branch === 'string' ? msg.branch : undefined,
        engine: typeof msg.engine === 'string' ? msg.engine : undefined,
        latestReply: typeof msg.latestReply === 'string' ? msg.latestReply : undefined,
        approvalId: typeof msg.approvalId === 'string' ? msg.approvalId : undefined,
        approvalTitle: typeof msg.approvalTitle === 'string' ? msg.approvalTitle : undefined,
        approvalDetail: typeof msg.approvalDetail === 'string' ? msg.approvalDetail : undefined,
      };
      if (type === 'task_done') {
        this.onTaskDoneCallback?.(session.info.userId, session.info.machineId, payload);
      } else {
        this.onWaitingForUserCallback?.(session.info.userId, session.info.machineId, payload);
      }
      return;
    }

    if (type === 'http_res_start') {
      const reqId = String(msg.reqId ?? '');
      const entry = session.pendingHttp.get(reqId);
      if (!entry) return;
      entry.resetTimer?.();
      entry.status = typeof msg.status === 'number' ? msg.status : 200;
      entry.headers = (msg.headers && typeof msg.headers === 'object' ? msg.headers : {}) as Record<string, string | string[]>;
      entry.onResponseStart?.(entry.status, entry.headers);
      if (!entry.streaming && !entry.onChunk) {
        const rawCl = entry.headers['content-length'] ?? entry.headers['Content-Length'];
        const declaredLen = Number(Array.isArray(rawCl) ? rawCl[0] : rawCl ?? '0');
        if (Number.isFinite(declaredLen) && declaredLen > entry.maxBufferedBytes) {
          clearTimeout(entry.timer);
          session.pendingHttp.delete(reqId);
          entry.chunks.length = 0;
          sendJsonFrame(session.ws, { type: 'http_abort', reqId });
          entry.reject(new Error(`AGY tunnel buffered response exceeded ${entry.maxBufferedBytes} bytes`));
        }
      }
      return;
    }

    if (type === 'http_res_chunk') {
      const reqId = String(msg.reqId ?? '');
      const entry = session.pendingHttp.get(reqId);
      if (!entry) return;
      entry.resetTimer?.();
      const chunk = typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : Buffer.alloc(0);
      if (chunk.length === 0) return;
      if (entry.onChunk) {
        entry.onChunk(chunk);
      } else if (entry.streaming && entry.res && !entry.res.destroyed) {
        entry.res.write(chunk);
      } else {
        entry.bufferedBytes += chunk.length;
        if (entry.bufferedBytes > entry.maxBufferedBytes) {
          clearTimeout(entry.timer);
          session.pendingHttp.delete(reqId);
          entry.chunks.length = 0;
          sendJsonFrame(session.ws, { type: 'http_abort', reqId });
          entry.reject(new Error(`AGY tunnel buffered response exceeded ${entry.maxBufferedBytes} bytes`));
          return;
        }
        entry.chunks.push(chunk);
      }
      return;
    }

    if (type === 'http_res_end') {
      const reqId = String(msg.reqId ?? '');
      const entry = session.pendingHttp.get(reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      session.pendingHttp.delete(reqId);
      entry.resolve();
      return;
    }

    if (type === 'http_res_error') {
      const reqId = String(msg.reqId ?? '');
      const entry = session.pendingHttp.get(reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      session.pendingHttp.delete(reqId);
      entry.reject(new Error(typeof msg.error === 'string' ? msg.error : 'Tunnel HTTP error'));
      return;
    }

    if (type === 'ws_open') {
      const wsId = String(msg.wsId ?? '');
      const entry = session.pendingWs.get(wsId);
      if (!entry) return;
      entry.opened = true;
      for (const item of entry.pendingOut) {
        sendJsonFrame(session.ws, {
          type: 'ws_msg',
          wsId,
          isBinary: item.isBinary,
          data: item.data.toString('base64'),
        });
      }
      entry.pendingOut = [];
      entry.pendingOutBytes = 0;
      return;
    }

    if (type === 'ws_msg') {
      const wsId = String(msg.wsId ?? '');
      const entry = session.pendingWs.get(wsId);
      if (!entry || entry.clientWs.readyState !== entry.clientWs.OPEN) return;
      const isBinary = Boolean(msg.isBinary);
      const dataBuf = typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : Buffer.alloc(0);
      entry.clientWs.send(isBinary ? dataBuf : dataBuf.toString('utf8'));
      return;
    }

    if (type === 'ws_close') {
      const wsId = String(msg.wsId ?? '');
      const entry = session.pendingWs.get(wsId);
      if (!entry) return;
      session.pendingWs.delete(wsId);
      if (entry.heartbeatTimer) {
        clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = undefined;
      }
      try {
        entry.clientWs.close(
          sanitizeWsCloseCode(msg.code),
          typeof msg.reason === 'string' ? msg.reason.slice(0, 100) : '',
        );
      } catch {
        // ignore
      }
    }
  }

  listSessions(userId?: string): AgyTunnelSession[] {
    const out: AgyTunnelSession[] = [];
    for (const s of this.sessions.values()) {
      if (s.ws.readyState !== s.ws.OPEN) continue;
      if (userId && s.info.userId !== userId) continue;
      out.push(s);
    }
    return out.sort((a, b) => Number(b.info.hubOnline) - Number(a.info.hubOnline) || b.info.lastHeartbeatMs - a.info.lastHeartbeatMs);
  }

  listMachines(userId?: string): AgyTunnelMachineInfo[] {
    const out: AgyTunnelMachineInfo[] = [];
    for (const s of this.sessions.values()) {
      if (s.ws.readyState !== s.ws.OPEN) continue;
      if (userId && s.info.userId !== userId) continue;
      out.push({ ...s.info });
    }
    return out.sort((a, b) => Number(b.hubOnline) - Number(a.hubOnline) || b.lastHeartbeatMs - a.lastHeartbeatMs);
  }

  getSession(userId: string | undefined, preferredMachineId?: string | null, allowFallback = false): AgyTunnelSession | null {
    if (!userId) return null;
    if (preferredMachineId) {
      const exact = this.sessions.get(this.sessionKey(userId, preferredMachineId));
      if (exact && exact.ws.readyState === exact.ws.OPEN) return exact;
      if (!allowFallback) return null;
    }
    const candidates = [...this.sessions.values()].filter(
      (s) => s.info.userId === userId && s.ws.readyState === s.ws.OPEN,
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.info.hubOnline) - Number(a.info.hubOnline) || b.info.lastHeartbeatMs - a.info.lastHeartbeatMs);
    return candidates[0] ?? null;
  }

  async fetchJson(
    session: AgyTunnelSession,
    method: 'GET' | 'POST',
    reqPath: string,
    bodyObj?: Record<string, unknown>,
    timeoutMs = 5_000,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : undefined;
    const headers: Record<string, string> = { accept: 'application/json', ...(extraHeaders ?? {}) };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const res = await this.proxyHttp(session, { method, path: reqPath, headers, body: payload, timeoutMs });
    const text = res.body.toString('utf8');
    try {
      return { status: res.status, data: JSON.parse(text) as Record<string, unknown> };
    } catch {
      return { status: res.status, data: { raw: text } };
    }
  }

  async proxyHttp(session: AgyTunnelSession, opts: AgyTunnelHttpOptions): Promise<AgyTunnelHttpResponse> {
    if (session.ws.readyState !== session.ws.OPEN) {
      throw new Error('AGY desktop tunnel is offline');
    }
    if (opts.streamTo && (opts.streamTo.destroyed || opts.streamTo.writableEnded)) {
      return { status: 499, headers: {}, body: Buffer.alloc(0) };
    }
    const reqId = `hr-${crypto.randomUUID().slice(0, 12)}`;
    let activeTimeoutMs = isLongLivedStreamRequest(opts.path, opts.headers)
      ? LONG_LIVED_STREAM_TIMEOUT_MS
      : (opts.timeoutMs ?? 30_000);

    let capturedStatus = 200;
    let capturedHeaders: Record<string, string | string[]> = {};
    let buffered: Buffer[] = [];
    let streamed = false;
    let streamClosed = false;

    await new Promise<void>((rawResolve, rawReject) => {
      let entry!: PendingHttpEntry;
      let onAbort: (() => void) | undefined;
      let onStreamClose: (() => void) | undefined;
      const cleanupListeners = () => {
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
        if (opts.streamTo && onStreamClose) {
          opts.streamTo.removeListener('close', onStreamClose);
          onStreamClose = undefined;
        }
      };
      const resolve = () => {
        cleanupListeners();
        rawResolve();
      };
      const reject = (err: Error) => {
        cleanupListeners();
        rawReject(err);
      };
      const armTimer = () => {
        if (entry?.timer) clearTimeout(entry.timer);
        const t = setTimeout(() => {
          session.pendingHttp.delete(reqId);
          sendJsonFrame(session.ws, { type: 'http_abort', reqId });
          reject(new Error(`AGY tunnel HTTP timeout after ${activeTimeoutMs}ms`));
        }, activeTimeoutMs);
        t.unref?.();
        if (entry) entry.timer = t;
        return t;
      };
      const initialTimer = armTimer();

      entry = {
        status: 200,
        headers: {},
        chunks: buffered,
        bufferedBytes: 0,
        maxBufferedBytes: opts.maxBufferedBytes ?? DEFAULT_TUNNEL_MAX_BUFFERED_BYTES,
        streaming: false,
        res: opts.streamTo,
        onChunk: opts.onChunk,
        resetTimer: () => {
          armTimer();
        },
        onResponseStart: (status, headers) => {
          if (streamClosed || opts.streamTo?.destroyed) return;
          capturedStatus = status;
          capturedHeaders = headers;
          opts.onResponse?.(status, headers);
          if (opts.streamTo && opts.shouldStream?.(status, headers)) {
            entry.streaming = true;
            streamed = true;
            const outHeaders = opts.sanitizeStreamHeaders
              ? opts.sanitizeStreamHeaders(status, headers)
              : { ...headers };
            if (!opts.streamTo.headersSent) {
              opts.streamTo.writeHead(status, outHeaders);
              opts.streamTo.flushHeaders?.();
            }
          }
          if (isLongLivedStreamResponse(headers, entry.streaming)) {
            activeTimeoutMs = Math.max(activeTimeoutMs, LONG_LIVED_STREAM_TIMEOUT_MS);
            entry.resetTimer?.();
          }
        },
        resolve,
        reject,
        timer: initialTimer,
      };
      session.pendingHttp.set(reqId, entry);

      const cleanHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(opts.headers)) {
        if (v !== undefined) cleanHeaders[k.toLowerCase()] = v;
      }
      if (opts.signal?.aborted) {
        clearTimeout(entry.timer);
        session.pendingHttp.delete(reqId);
        resolve();
        return;
      }
      const sent = sendJsonFrame(session.ws, {
        type: 'http_req',
        reqId,
        method: opts.method,
        path: opts.path,
        headers: cleanHeaders,
        ...(opts.body && opts.body.length > 0 ? { body: opts.body.toString('base64') } : {}),
      });
      if (!sent) {
        clearTimeout(entry.timer);
        session.pendingHttp.delete(reqId);
        reject(new Error('Failed to send request over AGY desktop tunnel'));
        return;
      }

      if (opts.signal) {
        onAbort = () => {
          if (session.pendingHttp.has(reqId)) {
            clearTimeout(entry.timer);
            session.pendingHttp.delete(reqId);
            sendJsonFrame(session.ws, { type: 'http_abort', reqId });
            resolve();
          }
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      if (opts.streamTo) {
        onStreamClose = () => {
          streamClosed = true;
          if (session.pendingHttp.has(reqId)) {
            clearTimeout(entry.timer);
            session.pendingHttp.delete(reqId);
            sendJsonFrame(session.ws, { type: 'http_abort', reqId });
            resolve();
          }
        };
        opts.streamTo.once('close', onStreamClose);
      }
    });

    if (opts.streamTo && (streamClosed || opts.streamTo.destroyed || opts.streamTo.writableEnded)) {
      return { status: capturedStatus, headers: capturedHeaders, body: Buffer.alloc(0) };
    }

    if (streamed && opts.streamTo) {
      if (!opts.streamTo.writableEnded) opts.streamTo.end();
      return { status: capturedStatus, headers: capturedHeaders, body: Buffer.alloc(0) };
    }

    const body = Buffer.concat(buffered);
    if (opts.streamTo) {
      const rewritten = opts.rewriteResponse ? opts.rewriteResponse(capturedStatus, capturedHeaders, body) : { headers: capturedHeaders, body };
      if (streamClosed || opts.streamTo.destroyed || opts.streamTo.writableEnded) {
        return { status: capturedStatus, headers: capturedHeaders, body: Buffer.alloc(0) };
      }
      if (!opts.streamTo.headersSent) {
        opts.streamTo.writeHead(capturedStatus, rewritten.headers);
      }
      opts.streamTo.end(rewritten.body);
      return { status: capturedStatus, headers: rewritten.headers, body: rewritten.body };
    }
    return { status: capturedStatus, headers: capturedHeaders, body };
  }

  proxyWebSocket(
    session: AgyTunnelSession,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    upstreamPath: string,
  ): void {
    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      const wsId = `ws-${crypto.randomUUID().slice(0, 12)}`;
      const heartbeatTimer = setInterval(() => {
        if (clientWs.readyState === clientWs.OPEN) {
          try {
            clientWs.ping();
          } catch {
            // ignore
          }
        }
      }, 20_000);
      heartbeatTimer.unref?.();
      const entry: PendingWsEntry = { clientWs, opened: false, pendingOut: [], pendingOutBytes: 0, heartbeatTimer };
      session.pendingWs.set(wsId, entry);

      const clearEntryHeartbeat = () => {
        if (entry.heartbeatTimer) {
          clearInterval(entry.heartbeatTimer);
          entry.heartbeatTimer = undefined;
        }
      };

      const cleanHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (
          lower === 'cookie' ||
          lower === 'authorization' ||
          lower === 'host' ||
          lower === 'origin' ||
          lower === 'connection' ||
          lower === 'upgrade' ||
          /^sec-websocket-(?:key|version|extensions|accept)$/.test(lower)
        ) {
          continue;
        }
        cleanHeaders[lower] = v;
      }
      sendJsonFrame(session.ws, {
        type: 'ws_open',
        wsId,
        path: upstreamPath,
        headers: cleanHeaders,
      });

      clientWs.on('message', (data, isBinary) => {
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        if (!entry.opened) {
          entry.pendingOutBytes += buf.length;
          if (entry.pendingOutBytes > MAX_WS_PENDING_OUT_BYTES) {
            entry.pendingOut = [];
            entry.pendingOutBytes = 0;
            clearEntryHeartbeat();
            if (session.pendingWs.delete(wsId)) {
              sendJsonFrame(session.ws, { type: 'ws_close', wsId, code: 1009, reason: 'pending queue too large' });
            }
            try {
              clientWs.close(1009, 'Pending message queue too large');
            } catch {
              // ignore
            }
            return;
          }
          entry.pendingOut.push({ data: buf, isBinary });
          return;
        }
        sendJsonFrame(session.ws, {
          type: 'ws_msg',
          wsId,
          isBinary,
          data: buf.toString('base64'),
        });
      });

      clientWs.on('close', (code, reason) => {
        clearEntryHeartbeat();
        if (session.pendingWs.delete(wsId)) {
          sendJsonFrame(session.ws, {
            type: 'ws_close',
            wsId,
            code: sanitizeWsCloseCode(code),
            reason: reason.toString('utf8'),
          });
        }
      });

      clientWs.on('error', () => {
        clearEntryHeartbeat();
        if (session.pendingWs.delete(wsId)) {
          sendJsonFrame(session.ws, { type: 'ws_close', wsId, code: 1011, reason: 'client ws error' });
        }
      });
    });
  }

  closeAll(): void {
    for (const [key, session] of [...this.sessions.entries()]) {
      this.teardownSession(key, session);
      try {
        session.ws.close(1001, 'host shutting down');
      } catch {
        // ignore
      }
    }
    try {
      this.wss.close();
    } catch {
      // ignore
    }
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = fsSync.statSync(candidate);
    if (!st.isFile() || st.size === 0) return false;
    fsSync.accessSync(candidate, process.platform === 'win32' ? fsSync.constants.R_OK : fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function locateTailcatBinary(explicitPath?: string): string | undefined {
  if (explicitPath?.trim()) {
    const abs = path.resolve(explicitPath.trim());
    return isExecutableFile(abs) ? abs : undefined;
  }
  const binName = process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
  const pathDirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => path.join(dir, binName));
  const candidates = [
    process.env.ROKBOT_TAILCAT_BIN?.trim(),
    process.env.ROKBOT_TAILCAT_BINARY?.trim(),
    '/Applications/RokBot.app/Contents/Resources/app.asar.unpacked/assets/bin/rokbot-tailcat',
    '/Applications/RokBot.app/Contents/Resources/rokbot-tailcat',
    `/usr/local/bin/${binName}`,
    `/usr/bin/${binName}`,
    path.resolve(os.homedir(), 'rokbot-tailcat', 'bin', binName),
    path.resolve(process.cwd(), 'bin', binName),
    path.resolve(process.cwd(), 'tailcat', 'bin', binName),
    path.resolve(process.cwd(), 'assets', 'bin', binName),
    path.resolve(process.cwd(), 'desktop', 'assets', 'bin', binName),
    path.resolve(os.homedir(), '.rokbot-local', 'bin', binName),
    ...pathDirs,
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (isExecutableFile(abs)) return abs;
  }
  return undefined;
}

interface ActiveForwardEntry {
  link: string;
  proc: ChildProcess;
  localUrl: string | null;
  path: string | null;
  ready: boolean;
  readyPromise: Promise<string | null>;
  lastUsedMs: number;
}

export const DEFAULT_TAILCAT_FORWARDER_IDLE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_TAILCAT_FORWARDER_MAX_ENTRIES = 16;

export class AgyTailcatForwarder {
  private readonly stateDir: string;
  private readonly explicitBinaryPath?: string;
  private readonly getRelayConfig?: () => AgyTailcatRelayConfig;
  private readonly idleTtlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, ActiveForwardEntry>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    opts: {
      stateDir?: string;
      binaryPath?: string;
      getRelayConfig?: () => AgyTailcatRelayConfig;
      idleTtlMs?: number;
      maxEntries?: number;
    } = {},
  ) {
    this.stateDir = opts.stateDir ?? path.join(os.tmpdir(), 'rokbot-agy-tailcat-fwd');
    this.explicitBinaryPath = opts.binaryPath;
    this.getRelayConfig = opts.getRelayConfig;
    this.idleTtlMs =
      typeof opts.idleTtlMs === 'number' && Number.isFinite(opts.idleTtlMs) && opts.idleTtlMs > 0
        ? opts.idleTtlMs
        : DEFAULT_TAILCAT_FORWARDER_IDLE_TTL_MS;
    this.maxEntries =
      typeof opts.maxEntries === 'number' && Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
        ? opts.maxEntries
        : DEFAULT_TAILCAT_FORWARDER_MAX_ENTRIES;
  }

  get size(): number {
    return this.entries.size;
  }

  isAvailable(): boolean {
    return Boolean(locateTailcatBinary(this.explicitBinaryPath));
  }

  private closeEntry(key: string, entry: ActiveForwardEntry): void {
    if (this.entries.get(key) === entry) {
      this.entries.delete(key);
    }
    try {
      entry.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.entries.size === 0) return;
    const intervalMs = Math.max(25, Math.min(60_000, Math.floor(this.idleTtlMs / 2)));
    const timer = setInterval(() => {
      this.sweepIdle();
    }, intervalMs);
    timer.unref?.();
    this.sweepTimer = timer;
  }

  private stopSweepTimerIfEmpty(): void {
    if (this.entries.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Close and evict expired idle or exited forwarder processes. */
  sweepIdle(now = Date.now()): number {
    let evicted = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      const dead = entry.proc.exitCode !== null || entry.proc.killed;
      const idle = now - entry.lastUsedMs >= this.idleTtlMs;
      if (dead || idle) {
        this.closeEntry(key, entry);
        evicted += 1;
      }
    }
    this.stopSweepTimerIfEmpty();
    return evicted;
  }

  private evictLruForCapacity(reserveSlots = 1): void {
    const limit = Math.max(0, this.maxEntries - reserveSlots);
    while (this.entries.size > limit) {
      const oldest = this.entries.entries().next().value as [string, ActiveForwardEntry] | undefined;
      if (!oldest) break;
      this.closeEntry(oldest[0], oldest[1]);
    }
    this.stopSweepTimerIfEmpty();
  }

  async resolve(link: string, waitForReadyMs = 4_500): Promise<string | null> {
    if (!isTailcatLink(link)) return null;
    const normalized = link.trim();
    const now = Date.now();
    this.sweepIdle(now);

    const existing = this.entries.get(normalized);
    if (existing && existing.proc.exitCode === null && !existing.proc.killed) {
      existing.lastUsedMs = now;
      this.entries.delete(normalized);
      this.entries.set(normalized, existing);
      if (existing.ready && existing.localUrl) return existing.localUrl;
      return await existing.readyPromise;
    }

    const binary = locateTailcatBinary(this.explicitBinaryPath);
    if (!binary) return null;

    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const idHash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
    const idPath = path.join(this.stateDir, `id-${idHash}.json`);
    let identity: unknown;
    try {
      identity = JSON.parse(await fs.readFile(idPath, 'utf8'));
    } catch {
      identity = undefined;
    }

    this.evictLruForCapacity(1);

    const proc = spawn(binary, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: proc.stdout });

    let entry!: ActiveForwardEntry;
    let settled = false;
    let settle!: (url: string | null) => void;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const readyPromise = new Promise<string | null>((resolve) => {
      settle = (url) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        resolve(url);
      };
    });

    entry = {
      link: normalized,
      proc,
      localUrl: null,
      path: null,
      ready: false,
      readyPromise,
      lastUsedMs: Date.now(),
    };
    this.entries.set(normalized, entry);
    this.ensureSweepTimer();

    const failAndCleanup = () => {
      rl.close();
      this.closeEntry(normalized, entry);
      this.stopSweepTimerIfEmpty();
      settle(null);
    };

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (entry.ready && entry.localUrl) {
        settle(entry.localUrl);
        return;
      }
      failAndCleanup();
    }, waitForReadyMs);
    timeoutTimer.unref?.();

    const relayCfg = this.getRelayConfig?.() ?? {};
    const relay = typeof relayCfg.relay === 'string' ? relayCfg.relay.trim() : '';
    const derpMapURL = typeof relayCfg.derpMapURL === 'string' ? relayCfg.derpMapURL.trim() : '';
    const cfg: Record<string, unknown> = {
      mode: 'forward',
      link: normalized,
      ...(identity !== undefined ? { identity } : {}),
      ...(relay ? { relay } : {}),
      ...(derpMapURL ? { derpMapURL } : {}),
    };
    proc.stdin.on('error', () => failAndCleanup());
    proc.stdin.write(`${JSON.stringify(cfg)}\n`);

    rl.on('line', (line) => {
      if (line.length > 65_536) return;
      try {
        const msg = JSON.parse(line) as {
          ready?: boolean;
          identity?: unknown;
          error?: string;
          status?: { localURL?: string; listening?: boolean; path?: string };
        };
        if (msg.error) {
          failAndCleanup();
          return;
        }
        if (typeof msg.status?.path === 'string' && msg.status.path.trim()) {
          entry.path = msg.status.path.trim();
        }
        if (msg.ready) {
          if (msg.identity !== undefined) {
            void fs.writeFile(idPath, JSON.stringify(msg.identity), { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
          }
          const url = msg.status?.localURL?.replace(/\/+$/, '') || null;
          entry.localUrl = url;
          entry.ready = Boolean(url);
          entry.lastUsedMs = Date.now();
          if (url) {
            settle(url);
          } else {
            failAndCleanup();
          }
        }
      } catch {
        // ignore non-JSON debug line
      }
    });

    proc.once('exit', () => {
      rl.close();
      if (this.entries.get(normalized) === entry) {
        this.entries.delete(normalized);
        this.stopSweepTimerIfEmpty();
      }
      settle(null);
    });
    proc.once('error', () => {
      failAndCleanup();
    });

    return await readyPromise;
  }

  closeAll(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const [key, entry] of [...this.entries.entries()]) {
      this.closeEntry(key, entry);
    }
    this.entries.clear();
  }
}
