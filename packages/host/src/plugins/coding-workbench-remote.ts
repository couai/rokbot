import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AuthContext } from '../auth/service.js';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError, isHttpsRequest, validateSameOriginCookieRequest } from '../util/http.js';
import { isAllowedUpstreamUrl as isAllowedUpstreamUrlImpl } from './agy-remote-client.js';
import {
  AgyTunnelHub,
  type AgyTunnelMachineInfo,
  type AgyTunnelSession,
  type AgyTunnelTaskDoneInfo,
} from './agy-tunnel.js';
import type { RemotePluginHost } from './types.js';
import type { PluginTriggerEngine } from './triggers.js';
import { HostLocalWorkbenchProxy } from './coding-workbench/local-http.js';
import type { AcpMcpInjectionConfig } from './coding-workbench/acp-client.js';

export const CODING_WORKBENCH_PLUGIN_ID = 'coding-workbench';
export const CODING_WORKBENCH_MOUNT_PREFIX = '/plugins/coding-workbench';
export const CODING_WORKBENCH_SESSION_COOKIE = 'rokbot_wb_session';
export const CODING_WORKBENCH_MACHINE_COOKIE = 'rokbot_wb_machine';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WORKBENCH_BUFFERED_BYTES = 16 * 1024 * 1024;

export interface CodingWorkbenchRuntimeContext {
  tunnelHub: AgyTunnelHub;
  localProxy?: HostLocalWorkbenchProxy;
  getLocalProxyUrl?: () => Promise<string | null>;
}

export interface WorkbenchProxyMachineInfo {
  machineId: string;
  label: string;
  platform: string;
  hubOnline: boolean;
  hubPid: number | null;
  hubPort: number | null;
  runningCount: number;
  waitingCount: number;
  engines: { codex?: boolean; claude?: boolean; agy?: boolean; acp?: boolean };
  lanUrl: string | null;
  transport: 'tunnel' | 'direct' | 'local-hub';
  isHostLocal?: boolean;
}

export type WorkbenchResolvedTarget =
  | {
      kind: 'http';
      url: string;
      transport: 'direct' | 'local-hub';
      machineId?: string;
      label?: string;
    }
  | {
      kind: 'tunnel';
      session: AgyTunnelSession;
      transport: 'tunnel';
      machineId: string;
      label: string;
    };

export function createCodingWorkbenchRuntimeContext(
  dataDir?: string,
  opts?: { getMcpInjectionConfig?: () => Promise<AcpMcpInjectionConfig | null> },
): CodingWorkbenchRuntimeContext {
  const localProxy = dataDir
    ? new HostLocalWorkbenchProxy(dataDir, { getMcpInjectionConfig: opts?.getMcpInjectionConfig })
    : undefined;
  return {
    tunnelHub: new AgyTunnelHub(),
    localProxy,
    getLocalProxyUrl: localProxy
      ? async () => {
          const ok = await localProxy.hasAnyEngine().catch(() => false);
          if (!ok) return null;
          return localProxy.start();
        }
      : undefined,
  };
}

function getSessionSecret(db: HostDatabase): string {
  const existing = db.getJsonScope<string | null>('coding_workbench_session_secret', null);
  if (typeof existing === 'string' && existing.length >= 32) return existing;
  const fresh = crypto.randomBytes(32).toString('hex');
  db.setJsonScope('coding_workbench_session_secret', fresh);
  return fresh;
}

function signSessionCookieValue(db: HostDatabase, userId: string): string {
  const secret = getSessionSecret(db);
  const payload = Buffer.from(
    JSON.stringify({ userId, exp: Date.now() + SESSION_TTL_MS }),
    'utf8',
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyWorkbenchSessionCookie(
  db: HostDatabase,
  cookieHeader: string | undefined,
): { userId: string } | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)rokbot_wb_session=([^;\s]+)/);
  if (!match?.[1]) return null;
  let raw: string;
  try {
    raw = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', getSessionSecret(db)).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { userId?: string; exp?: number };
    if (!parsed.userId || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return { userId: parsed.userId };
  } catch {
    return null;
  }
}

function getMachineCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)rokbot_wb_machine=([^;\s]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function getMachineFromReferer(referer: string | undefined): string | null {
  if (!referer) return null;
  try {
    const u = new URL(referer);
    return u.searchParams.get('machine')?.trim() || null;
  } catch {
    return null;
  }
}

function stripMountAndTicket(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  const basePath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  let stripped = basePath;
  if (stripped === CODING_WORKBENCH_MOUNT_PREFIX) {
    stripped = '/';
  } else if (stripped.startsWith(`${CODING_WORKBENCH_MOUNT_PREFIX}/`)) {
    stripped = stripped.slice(CODING_WORKBENCH_MOUNT_PREFIX.length);
  }
  if (!stripped.startsWith('/')) stripped = `/${stripped}`;
  if (qIdx < 0) return stripped;
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  params.delete('ticket');
  params.delete('machine');
  const qs = params.toString();
  return qs ? `${stripped}?${qs}` : stripped;
}

function readReqBodyBuffer(req: IncomingMessage, maxBytes = 40 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        const err = new HttpError(413, 'Request body too large');
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function renderWorkbenchOfflineHtml(errMsg?: string): string {
  const safeErr = (errMsg ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]!));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>编码工作台离线</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f8f8f7;color:#171717}
  .card{max-width:440px;margin:20px;padding:28px;border-radius:18px;background:#fff;border:1px solid #e2e2dd;text-align:center}
  h1{font-size:18px;margin:0 0 10px}
  p{font-size:13.5px;line-height:1.6;color:#6c6c67;margin:0 0 18px}
  button{height:34px;padding:0 16px;border-radius:999px;border:0;background:#111;color:#fff;font-size:13px;font-weight:600;cursor:pointer}
  @media (prefers-color-scheme:dark){
    body{background:#0f0f11;color:#f3f3f1}
    .card{background:#17171a;border-color:#2a2a31}
    p{color:#a0a09a}
    button{background:#f3f3f1;color:#111}
  }
</style>
</head>
<body>
  <div class="card">
    <h1>未检测到在线的编码工作台桌面端</h1>
    <p>请在安装了 Codex / Claude Code 的电脑上打开最新版 RokBot Desktop，建立安全反向隧道后即可在网页、iOS 和 Android 上远程管理编码会话。</p>
    ${safeErr ? `<p style="font-size:12px;opacity:.75">${safeErr}</p>` : ''}
    <button onclick="location.reload()">重新检测</button>
  </div>
</body>
</html>`;
}

export async function listWorkbenchProxyMachines(
  runtime: CodingWorkbenchRuntimeContext | undefined,
  userId?: string,
  userRole: 'admin' | 'member' = 'member',
): Promise<WorkbenchProxyMachineInfo[]> {
  if (!runtime) return [];
  const machines: AgyTunnelMachineInfo[] = runtime.tunnelHub.listMachines(userId);
  const out: WorkbenchProxyMachineInfo[] = machines.map((m) => ({
    machineId: m.machineId,
    label: m.label,
    platform: m.platform,
    hubOnline: m.hubOnline,
    hubPid: m.hubPid,
    hubPort: m.hubPort,
    runningCount: m.runningCount,
    waitingCount: m.waitingCount ?? 0,
    engines: m.engines ?? {},
    lanUrl: m.lanUrl,
    transport: 'tunnel',
  }));
  if (userRole === 'admin' && runtime.localProxy) {
    const hasEngine = await runtime.localProxy.hasAnyEngine().catch(() => false);
    if (hasEngine) {
      const summary = await runtime.localProxy.getSummary().catch(() => ({
        engines: { codex: false, claude: false },
        runningCount: 0,
        waitingCount: 0,
      }));
      out.push({
        machineId: 'host-local',
        label: 'Host 本机',
        platform: process.platform,
        hubOnline: true,
        hubPid: process.pid,
        hubPort: runtime.localProxy.port || null,
        runningCount: summary.runningCount,
        waitingCount: summary.waitingCount,
        engines: summary.engines,
        lanUrl: null,
        transport: 'local-hub',
        isHostLocal: true,
      });
    }
  }
  return out;
}

export async function resolveWorkbenchTarget(
  config: Record<string, unknown>,
  runtime: CodingWorkbenchRuntimeContext | undefined,
  userId?: string,
  preferredMachineId?: string | null,
  opts?: { allowMachineFallback?: boolean; userRole?: 'admin' | 'member' },
): Promise<WorkbenchResolvedTarget | null> {
  const userRole: 'admin' | 'member' = opts?.userRole ?? (userId ? 'member' : 'admin');
  const isAdmin = userRole === 'admin';
  const configuredRaw = typeof config.upstreamUrl === 'string' ? config.upstreamUrl.trim() : '';
  if (configuredRaw && configuredRaw.toLowerCase() !== 'auto') {
    if (!isAdmin) return null;
    const explicit = isAllowedUpstreamUrlImpl(configuredRaw);
    return explicit ? { kind: 'http', url: explicit, transport: 'direct', label: 'Direct Upstream' } : null;
  }
  if (!runtime) return null;
  if (preferredMachineId === 'host-local') {
    if (!isAdmin || !runtime.getLocalProxyUrl) return null;
    const localUrl = await runtime.getLocalProxyUrl();
    if (!localUrl) return null;
    return { kind: 'http', url: localUrl, transport: 'local-hub', machineId: 'host-local', label: 'Host 本机' };
  }
  if (userId) {
    const session = runtime.tunnelHub.getSession(
      userId,
      preferredMachineId,
      opts?.allowMachineFallback !== false,
    );
    if (session) {
      return {
        kind: 'tunnel',
        session,
        transport: 'tunnel',
        machineId: session.info.machineId,
        label: session.info.label,
      };
    }
  }
  if (isAdmin && opts?.allowMachineFallback !== false && runtime.getLocalProxyUrl) {
    const localUrl = await runtime.getLocalProxyUrl();
    if (localUrl) {
      return { kind: 'http', url: localUrl, transport: 'local-hub', machineId: 'host-local', label: 'Host 本机' };
    }
  }
  return null;
}

export async function proxyWorkbenchJson<T = Record<string, unknown>>(
  target: WorkbenchResolvedTarget,
  runtime: CodingWorkbenchRuntimeContext | undefined,
  method: string,
  reqPath: string,
  body?: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<{ status: number; data: T }> {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
  const headers: Record<string, string | string[] | undefined> = {
    Accept: 'application/json',
    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
  };

  if (target.kind === 'tunnel') {
    if (!runtime) throw new Error('Coding workbench runtime unavailable');
    const resp = await runtime.tunnelHub.proxyHttp(target.session, {
      method,
      path: reqPath,
      headers,
      body: payload,
      timeoutMs,
      maxBufferedBytes: MAX_WORKBENCH_BUFFERED_BYTES,
    });
    const text = resp.body.toString('utf8');
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    return { status: resp.status, data: parsed as T };
  }

  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, target.url);
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const declared = Number(res.headers['content-length'] ?? '0');
        if (Number.isFinite(declared) && declared > MAX_WORKBENCH_BUFFERED_BYTES) {
          settled = true;
          res.destroy();
          req.destroy();
          reject(new Error('Workbench upstream response too large'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          if (settled) return;
          total += c.length;
          if (total > MAX_WORKBENCH_BUFFERED_BYTES) {
            settled = true;
            chunks.length = 0;
            res.destroy();
            req.destroy();
            reject(new Error('Workbench upstream response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, data: parsed as T });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Workbench upstream timeout')));
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export async function fetchWorkbenchHealth(
  config: Record<string, unknown>,
  runtime: CodingWorkbenchRuntimeContext | undefined,
  userId?: string,
  preferredMachineId?: string | null,
  userRole: 'admin' | 'member' = 'member',
): Promise<{
  online: boolean;
  transport: 'tunnel' | 'direct' | 'local-hub' | null;
  machineId: string | null;
  label: string | null;
  engines: { codex?: boolean; claude?: boolean; agy?: boolean; acp?: boolean };
  runningCount: number;
  waitingCount: number;
  engineDetails: Array<Record<string, unknown>>;
  machines: WorkbenchProxyMachineInfo[];
  error?: string;
}> {
  const machines = await listWorkbenchProxyMachines(runtime, userId, userRole);
  const target = await resolveWorkbenchTarget(config, runtime, userId, preferredMachineId, {
    allowMachineFallback: !preferredMachineId,
    userRole,
  });
  if (!target) {
    return {
      online: false,
      transport: null,
      machineId: null,
      label: null,
      engines: {},
      runningCount: 0,
      waitingCount: 0,
      engineDetails: [],
      machines,
      error: 'No connected Coding Workbench desktop machine',
    };
  }
  try {
    const resp = await proxyWorkbenchJson<Record<string, unknown>>(target, runtime, 'GET', '/api/health', undefined, 4_000);
    const d = resp.data ?? {};
    return {
      online: resp.status >= 200 && resp.status < 300,
      transport: target.transport,
      machineId: target.machineId ?? null,
      label: target.label ?? null,
      engines: (d.engines as { codex?: boolean; claude?: boolean }) ?? {},
      runningCount: typeof d.runningCount === 'number' ? d.runningCount : 0,
      waitingCount: typeof d.waitingCount === 'number' ? d.waitingCount : 0,
      engineDetails: Array.isArray(d.engineDetails) ? (d.engineDetails as Array<Record<string, unknown>>) : [],
      machines,
    };
  } catch (err) {
    return {
      online: false,
      transport: target.transport,
      machineId: target.machineId ?? null,
      label: target.label ?? null,
      engines: {},
      runningCount: 0,
      waitingCount: 0,
      engineDetails: [],
      machines,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const DIRECT_UPSTREAM_TIMEOUT_MS = 30_000;

export interface CodingWorkbenchHttpDeps {
  db: HostDatabase;
  engine: RemotePluginHost;
  bus: EventBus;
  runtime?: CodingWorkbenchRuntimeContext;
  upstreamTimeoutMs?: number;
}

function checkWorkbenchAuth(
  req: IncomingMessage,
  url: URL,
  auth: AuthContext | null,
  deps: CodingWorkbenchHttpDeps,
): { ok: true; userId: string; userRole: 'admin' | 'member'; isBearerAuth: boolean; setCookieValue?: string } | { ok: false } {
  if (auth) {
    const existing = verifyWorkbenchSessionCookie(deps.db, req.headers.cookie);
    return {
      ok: true,
      userId: auth.user.id,
      userRole: auth.user.role,
      isBearerAuth: auth.via === 'bearer',
      setCookieValue:
        existing && existing.userId === auth.user.id ? undefined : signSessionCookieValue(deps.db, auth.user.id),
    };
  }
  const ticket = url.searchParams.get('ticket');
  if (ticket) {
    const verified = deps.engine.verifyUiTicketDetails(CODING_WORKBENCH_PLUGIN_ID, ticket);
    if (verified) {
      const user = deps.db.getUserById(verified.userId);
      if (!user) return { ok: false };
      return {
        ok: true,
        userId: verified.userId,
        userRole: user.role,
        isBearerAuth: false,
        setCookieValue: signSessionCookieValue(deps.db, verified.userId),
      };
    }
  }
  const sess = verifyWorkbenchSessionCookie(deps.db, req.headers.cookie);
  if (sess) {
    const user = deps.db.getUserById(sess.userId);
    if (!user) return { ok: false };
    return { ok: true, userId: sess.userId, userRole: user.role, isBearerAuth: false };
  }
  return { ok: false };
}

export async function handleCodingWorkbenchHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext | null,
  deps: CodingWorkbenchHttpDeps,
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== CODING_WORKBENCH_MOUNT_PREFIX && !pathname.startsWith(`${CODING_WORKBENCH_MOUNT_PREFIX}/`)) {
    return false;
  }

  // Allow cross-origin iframes (Desktop / Web / mobile WebView)
  res.removeHeader('X-Frame-Options');

  const plugin = deps.engine.getInstalled(CODING_WORKBENCH_PLUGIN_ID);
  if (!plugin || !plugin.enabled) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'coding-workbench plugin is not enabled' }));
    return true;
  }

  const authCheck = checkWorkbenchAuth(req, url, auth, deps);
  if (!authCheck.ok) {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    if (wantsHtml) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:40px;text-align:center"><h2>需要登录 RokBot</h2><p>请从 RokBot 工作台入口打开编码工作台。</p></body>');
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'authentication required for coding-workbench' }));
    }
    return true;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const csrfErr = validateSameOriginCookieRequest(req, { isBearerAuth: authCheck.isBearerAuth });
    if (csrfErr) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: csrfErr }));
      return true;
    }
  }

  const cookiesToSet: string[] = [];
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  if (authCheck.setCookieValue) {
    cookiesToSet.push(
      `${CODING_WORKBENCH_SESSION_COOKIE}=${encodeURIComponent(authCheck.setCookieValue)}; Path=${CODING_WORKBENCH_MOUNT_PREFIX}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureAttr}`,
    );
  }
  const queryMachine = url.searchParams.get('machine')?.trim() || null;
  if (queryMachine) {
    cookiesToSet.push(
      `${CODING_WORKBENCH_MACHINE_COOKIE}=${encodeURIComponent(queryMachine)}; Path=${CODING_WORKBENCH_MOUNT_PREFIX}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureAttr}`,
    );
  }
  const preferredMachineId = queryMachine ?? getMachineFromReferer(req.headers.referer) ?? getMachineCookie(req.headers.cookie);

  if (pathname === CODING_WORKBENCH_MOUNT_PREFIX) {
    const headers: Record<string, string | string[]> = {
      Location: `${CODING_WORKBENCH_MOUNT_PREFIX}/${url.search}`,
      'Cache-Control': 'no-store',
    };
    if (cookiesToSet.length > 0) headers['Set-Cookie'] = cookiesToSet;
    res.writeHead(302, headers);
    res.end();
    return true;
  }

  const target = await resolveWorkbenchTarget(plugin.config, deps.runtime, authCheck.userId, preferredMachineId, {
    allowMachineFallback: !queryMachine,
    userRole: authCheck.userRole,
  });
  if (!target) {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    const headers: Record<string, string | string[]> = { 'Cache-Control': 'no-store' };
    if (cookiesToSet.length > 0) headers['Set-Cookie'] = cookiesToSet;
    if (wantsHtml) {
      headers['Content-Type'] = 'text/html; charset=utf-8';
      res.writeHead(502, headers);
      res.end(renderWorkbenchOfflineHtml());
    } else {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      res.writeHead(502, headers);
      res.end(JSON.stringify({ ok: false, error: 'coding-workbench upstream unreachable' }));
    }
    return true;
  }

  const upstreamPath = stripMountAndTicket(req.url || `${pathname}${url.search}`);
  const fwdHeaders: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'origin' ||
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'transfer-encoding' ||
      lower === 'upgrade' ||
      lower === 'authorization' ||
      lower === 'cookie' ||
      lower === 'content-length'
    ) {
      continue;
    }
    fwdHeaders[k] = v;
  }

  if (target.kind === 'tunnel' && deps.runtime) {
    const body = await readReqBodyBuffer(req);
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    try {
      await deps.runtime.tunnelHub.proxyHttp(target.session, {
        method: req.method ?? 'GET',
        path: upstreamPath,
        headers: fwdHeaders,
        body: body.length > 0 ? body : undefined,
        signal: ac.signal,
        streamTo: res,
        maxBufferedBytes: MAX_WORKBENCH_BUFFERED_BYTES,
        sanitizeStreamHeaders: (_status, hdrs) => {
          const out: Record<string, string | string[]> = { ...hdrs };
          delete out['x-frame-options'];
          delete out['X-Frame-Options'];
          if (cookiesToSet.length > 0) {
            const prev = out['set-cookie'] ? (Array.isArray(out['set-cookie']) ? out['set-cookie'] : [out['set-cookie']]) : [];
            out['set-cookie'] = [...prev, ...cookiesToSet];
          }
          return out;
        },
        shouldStream: (_status, hdrs) => {
          const ct = String(hdrs['content-type'] ?? hdrs['Content-Type'] ?? '').toLowerCase();
          return ct.includes('text/event-stream');
        },
        rewriteResponse: (_status, hdrs, buf) => {
          const out: Record<string, string | string[]> = { ...hdrs };
          delete out['x-frame-options'];
          delete out['X-Frame-Options'];
          if (cookiesToSet.length > 0) {
            const prev = out['set-cookie'] ? (Array.isArray(out['set-cookie']) ? out['set-cookie'] : [out['set-cookie']]) : [];
            out['set-cookie'] = [...prev, ...cookiesToSet];
          }
          return { headers: out, body: buf };
        },
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    }
    return true;
  }

  // Direct HTTP upstream proxy (admin-configured upstreamUrl)
  const u = new URL(upstreamPath, (target as Extract<WorkbenchResolvedTarget, { kind: 'http' }>).url);
  const mod = u.protocol === 'https:' ? https : http;
  const timeoutMs = deps.upstreamTimeoutMs ?? DIRECT_UPSTREAM_TIMEOUT_MS;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timedOut = false;
    let upstreamRes: http.IncomingMessage | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const cleanupUpstream = () => {
      if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
      if (!pReq.destroyed) pReq.destroy();
    };
    const pReq = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: req.method ?? 'GET',
        headers: fwdHeaders,
      },
      (pRes) => {
        upstreamRes = pRes;
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(pRes.headers)) {
          if (v === undefined || k.toLowerCase() === 'x-frame-options') continue;
          outHeaders[k] = v;
        }
        if (cookiesToSet.length > 0) {
          const prev = outHeaders['set-cookie']
            ? Array.isArray(outHeaders['set-cookie'])
              ? outHeaders['set-cookie']
              : [outHeaders['set-cookie']]
            : [];
          outHeaders['set-cookie'] = [...prev, ...cookiesToSet];
        }
        const ct = String(pRes.headers['content-type'] ?? '').toLowerCase();
        if (ct.includes('text/event-stream')) {
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          res.setTimeout?.(0);
          pReq.setTimeout(0);
          pRes.setTimeout?.(0);
        }
        if (!res.headersSent) {
          res.writeHead(pRes.statusCode ?? 200, outHeaders);
          if (ct.includes('text/event-stream')) res.flushHeaders?.();
        }
        pRes.pipe(res);
        pRes.on('end', finish);
        pRes.on('close', finish);
        pRes.on('error', (err) => {
          cleanupUpstream();
          if (timedOut) {
            finish();
            return;
          }
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          } else if (!res.writableEnded) {
            res.destroy(err);
          }
          finish();
        });
      },
    );
    pReq.setTimeout(timeoutMs, () => {
      timedOut = true;
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'coding-workbench upstream timed out' }));
      } else if (!res.writableEnded) {
        res.destroy(new Error('coding-workbench upstream timed out'));
      }
      cleanupUpstream();
      finish();
    });
    pReq.on('error', (err) => {
      cleanupUpstream();
      if (timedOut) {
        finish();
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
      finish();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        cleanupUpstream();
      }
      finish();
    });
    res.on('error', () => {
      cleanupUpstream();
      finish();
    });
    req.on('error', () => {
      cleanupUpstream();
      finish();
    });
    req.pipe(pReq);
  });
  return true;
}

export async function handleCodingWorkbenchUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  deps: CodingWorkbenchHttpDeps & { authenticate: (r: IncomingMessage) => Promise<AuthContext | null> | AuthContext | null },
): Promise<boolean> {
  if (!url.pathname.startsWith(`${CODING_WORKBENCH_MOUNT_PREFIX}/`)) return false;
  const plugin = deps.engine.getInstalled(CODING_WORKBENCH_PLUGIN_ID);
  if (!plugin || !plugin.enabled) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  const auth = await deps.authenticate(req);
  const authCheck = checkWorkbenchAuth(req, url, auth, deps);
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
  const preferredMachineId = queryMachine ?? getMachineFromReferer(req.headers.referer) ?? getMachineCookie(req.headers.cookie);
  const session = deps.runtime?.tunnelHub.getSession(
    authCheck.userId,
    preferredMachineId,
    !queryMachine,
  );
  if (!session || !deps.runtime) {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  const upstreamPath = stripMountAndTicket(req.url || `${url.pathname}${url.search}`);
  deps.runtime.tunnelHub.proxyWebSocket(session, req, socket, head, upstreamPath);
  return true;
}

export class CodingWorkbenchEventBridge {
  private readonly recentEvents = new Map<string, number>();

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly engine: RemotePluginHost,
    private readonly runtime: CodingWorkbenchRuntimeContext,
    private readonly triggers: PluginTriggerEngine,
  ) {
    this.runtime.tunnelHub.setTaskDoneHandler((userId, machineId, info) => {
      void this.handleEvent('task_done', userId, machineId, info);
    });
    this.runtime.tunnelHub.setWaitingForUserHandler((userId, machineId, info) => {
      void this.handleEvent('waiting_for_user', userId, machineId, info);
    });
  }

  private isDuplicate(key: string): boolean {
    const now = Date.now();
    for (const [k, ts] of this.recentEvents) {
      if (now - ts > 15_000) this.recentEvents.delete(k);
    }
    if (this.recentEvents.has(key)) return true;
    this.recentEvents.set(key, now);
    return false;
  }

  private async handleEvent(
    event: 'task_done' | 'waiting_for_user',
    userId: string,
    machineId: string,
    info: AgyTunnelTaskDoneInfo,
  ): Promise<void> {
    const plugin = this.engine.getInstalled(CODING_WORKBENCH_PLUGIN_ID);
    if (!plugin || !plugin.enabled) return;

    const threadId = info.threadId || info.conversationId || info.id || '';
    const dedupeKey = `${event}:${machineId}:${threadId}:${info.approvalId ?? ''}`;
    if (this.isDuplicate(dedupeKey)) return;

    const data: Record<string, unknown> = {
      id: threadId,
      threadId,
      conversationId: threadId,
      machineId,
      title: info.title || threadId.slice(0, 8),
      projectId: info.projectId,
      projectName: info.projectName,
      branch: info.branch,
      engine: info.engine,
      elapsedSec: info.elapsedSec,
      latestReply: info.latestReply,
      approvalId: info.approvalId,
      approvalTitle: info.approvalTitle,
      approvalDetail: info.approvalDetail,
    };

    try {
      await this.triggers.handleEvent({
        pluginId: CODING_WORKBENCH_PLUGIN_ID,
        event,
        data,
        ownerUserId: userId,
      });
    } catch (err) {
      console.warn('[coding-workbench] trigger emit failed:', err instanceof Error ? err.message : String(err));
    }

    if (plugin.config.forwardNotificationsToRokBot !== false) {
      this.publishNotification(event, userId, machineId, info, threadId);
    }
  }

  private publishNotification(
    event: 'task_done' | 'waiting_for_user',
    userId: string,
    machineId: string,
    info: AgyTunnelTaskDoneInfo,
    threadId: string,
  ): void {
    const title = event === 'waiting_for_user' ? '编码工作台 · 等待审批' : '编码工作台 · 任务完成';
    const baseName = info.title || '编码任务';
    const body =
      event === 'waiting_for_user'
        ? `${baseName}${info.approvalTitle ? ` · ${info.approvalTitle}` : ''}`
        : `${baseName}${info.elapsedSec ? ` (${info.elapsedSec}s)` : ''}`;
    const qs = new URLSearchParams();
    if (threadId) qs.set('c', threadId);
    if (machineId) qs.set('machine', machineId);
    const deepLink = `rokbot://plugins/${CODING_WORKBENCH_PLUGIN_ID}${qs.toString() ? `?${qs.toString()}` : ''}`;
    const now = Date.now();
    const createdAtIso = new Date(now).toISOString();
    const id = `wb-${event}-${crypto.randomUUID()}`;
    try {
      this.db.db
        .prepare(
          `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
           VALUES (?, ?, ?, 'plugin', ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, CODING_WORKBENCH_PLUGIN_ID, title, body, deepLink, createdAtIso, now);
    } catch {
      // tolerate older schema
    }
    try {
      this.db.db
        .prepare(
          `INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, NULL, 'plugin-task', ?, ?, 'unread', ?, ?, ?)`,
        )
        .run(
          `act-${id}`,
          userId,
          title,
          body,
          JSON.stringify({ pluginId: CODING_WORKBENCH_PLUGIN_ID, threadId, machineId, deepLink }),
          now,
          now,
        );
    } catch {
      // tolerate older schema
    }
    this.bus.publishNotification(userId, {
      id,
      type: 'plugin',
      agentId: CODING_WORKBENCH_PLUGIN_ID,
      title,
      body,
      deepLink,
      createdAt: createdAtIso,
      read: false,
    });
  }

  stop(): void {
    this.runtime.tunnelHub.setTaskDoneHandler(() => {});
    this.runtime.tunnelHub.setWaitingForUserHandler(() => {});
  }
}
