import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AuthContext } from '../auth/service.js';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { isHttpsRequest } from '../util/http.js';
import {
  AgyEmbeddedProxy,
  discoverAntigravityHub,
} from './agy-embedded-proxy.js';
import {
  AgyTailcatForwarder,
  AgyTunnelHub,
  isTailcatLink,
  type AgyTailcatRelayConfig,
  type AgyTunnelMachineInfo,
  type AgyTunnelSession,
} from './agy-tunnel.js';
import {
  assertConnectRpcResponse,
  createHttpConnectRpc,
  getAllCascadeTrajectoriesWithRpc,
  getAgyEnrichedStatus,
  isAllowedUpstreamUrl as isAllowedUpstreamUrlImpl,
  resolveAgyConversationProjectMeta,
  type AgyCompactTask,
  type AgyConnectRpcFn,
  type AgyProjectInfo,
} from './agy-remote-client.js';
import type { RemotePluginHost } from './types.js';
import type { PluginTriggerEngine } from './triggers.js';

export const AGY_REMOTE_PLUGIN_ID = 'agy-remote';
export const AGY_REMOTE_MOUNT_PREFIX = '/plugins/agy-remote';
export const AGY_REMOTE_SESSION_COOKIE = 'rokbot_agy_session';
export const AGY_REMOTE_MACHINE_COOKIE = 'rokbot_agy_machine';

const DEFAULT_CANDIDATES = ['http://127.0.0.1:55999', 'http://host.docker.internal:55999'];
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const HEALTH_CACHE_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 1_500;

export type AgyTransportKind = 'tailcat' | 'tunnel' | 'local-hub' | 'legacy-proxy';

export interface AgyRuntimeContext {
  tunnelHub: AgyTunnelHub;
  tailcatForwarder: AgyTailcatForwarder;
  localProxy: AgyEmbeddedProxy;
  getLocalProxyUrl(): Promise<string | null>;
}

export interface AgyDiscoveredMachine {
  machineId: string;
  label: string;
  platform: string;
  hubOnline: boolean;
  hubPid: number | null;
  hubPort: number | null;
  runningCount: number;
  tailcatLink: string | null;
  lanUrl: string | null;
  transport: AgyTransportKind;
  isHostLocal?: boolean;
  caffeinate: { enabled: boolean; pid: number | null; since: number | null };
}

export type AgyResolvedTarget =
  | {
      kind: 'http';
      url: string;
      transport: AgyTransportKind;
      machineId?: string;
      label?: string;
      tailcatLink?: string | null;
    }
  | {
      kind: 'tunnel';
      session: AgyTunnelSession;
      transport: 'tunnel';
      machineId: string;
      label: string;
      tailcatLink: string | null;
    };

export interface AgyRemoteHealth {
  online: boolean;
  upstreamUrl: string | null;
  transport?: AgyTransportKind | null;
  machineId?: string | null;
  label?: string | null;
  tailcatLink?: string | null;
  hubOnline: boolean;
  hubPid: number | null;
  hubPort?: number | null;
  runningCount: number;
  waitingCount?: number;
  runningTasks?: AgyCompactTask[];
  waitingTasks?: AgyCompactTask[];
  recentTasks?: AgyCompactTask[];
  caffeinate: { enabled: boolean; pid: number | null; since: number | null };
  version: string | null;
  machines?: AgyDiscoveredMachine[];
  error?: string;
}

export interface AgyRemotePortEntry {
  port: number;
  host: string;
  command: string;
  label: string;
  detail: string;
  url: string;
}

let cachedUpstream: { key: string; url: string; exp: number } | null = null;

export function invalidateAgyUpstreamCache(): void {
  cachedUpstream = null;
}

function getSessionSecret(db: HostDatabase): string {
  const existing = db.getJsonScope<string | null>('agy_remote_session_secret', null);
  if (typeof existing === 'string' && existing.length >= 32) return existing;
  const fresh = crypto.randomBytes(32).toString('hex');
  db.setJsonScope('agy_remote_session_secret', fresh);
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

export function verifyAgySessionCookie(
  db: HostDatabase,
  cookieHeader: string | undefined,
): { userId: string } | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)rokbot_agy_session=([^;\s]+)/);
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
  if (!payload || !sig) return null;
  const secret = getSessionSecret(db);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      userId?: string;
      exp?: number;
    };
    if (!parsed.userId || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    return { userId: parsed.userId };
  } catch {
    return null;
  }
}

function isAllowedUpstreamUrl(raw: string): string | null {
  return isAllowedUpstreamUrlImpl(raw);
}

function httpGetJson(baseUrl: string, reqPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, data: parsed });
          } catch {
            reject(new Error(`Invalid JSON from ${u.toString()}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('probe timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

function httpPostJson(
  baseUrl: string,
  reqPath: string,
  bodyObj: Record<string, unknown>,
  timeoutMs = 3_000,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, data: parsed });
          } catch {
            resolve({ status: res.statusCode ?? 0, data: { raw: text } });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

export function createAgyRuntimeContext(opts?: {
  tailcatStateDir?: string;
  getTailcatRelayConfig?: () => AgyTailcatRelayConfig;
}): AgyRuntimeContext {
  const tunnelHub = new AgyTunnelHub();
  if (opts?.getTailcatRelayConfig) {
    tunnelHub.setRelayConfigProvider(opts.getTailcatRelayConfig);
  }
  const tailcatForwarder = new AgyTailcatForwarder({
    stateDir: opts?.tailcatStateDir,
    getRelayConfig: opts?.getTailcatRelayConfig,
  });
  const localProxy = new AgyEmbeddedProxy({ host: '127.0.0.1', port: 0 });
  return {
    tunnelHub,
    tailcatForwarder,
    localProxy,
    async getLocalProxyUrl(): Promise<string | null> {
      const hub = localProxy.getHub();
      if (!hub) return null;
      return await localProxy.start();
    },
  };
}

export async function listAgyMachines(
  runtime: AgyRuntimeContext | undefined,
  userId?: string,
  userRole: 'admin' | 'member' = 'member',
): Promise<AgyDiscoveredMachine[]> {
  if (!runtime) return [];
  const out: AgyDiscoveredMachine[] = [];
  const remote: AgyTunnelMachineInfo[] = runtime.tunnelHub.listMachines(userId);
  for (const m of remote) {
    out.push({
      machineId: m.machineId,
      label: m.label,
      platform: m.platform,
      hubOnline: m.hubOnline,
      hubPid: m.hubPid,
      hubPort: m.hubPort,
      runningCount: m.runningCount,
      tailcatLink: m.tailcatLink,
      lanUrl: m.lanUrl,
      transport: 'tunnel',
      caffeinate: m.caffeinate,
    });
  }
  if (userRole === 'admin') {
    const localHub = discoverAntigravityHub();
    if (localHub) {
      out.push({
        machineId: 'host-local',
        label: 'Host 本机',
        platform: process.platform,
        hubOnline: true,
        hubPid: localHub.pid,
        hubPort: localHub.httpPort,
        runningCount: 0,
        tailcatLink: null,
        lanUrl: null,
        transport: 'local-hub',
        isHostLocal: true,
        caffeinate: runtime.localProxy.getCaffeinateStatus(),
      });
    }
  }
  return out;
}

export async function resolveAgyTarget(
  config: Record<string, unknown>,
  runtime?: AgyRuntimeContext,
  userId?: string,
  preferredMachineId?: string | null,
  opts?: { allowMachineFallback?: boolean; preferDirectHttp?: boolean; userRole?: 'admin' | 'member' },
): Promise<AgyResolvedTarget | null> {
  const userRole: 'admin' | 'member' = opts?.userRole ?? (userId ? 'member' : 'admin');
  const isAdmin = userRole === 'admin';
  const configuredRaw = typeof config.upstreamUrl === 'string' ? config.upstreamUrl.trim() : '';
  if (configuredRaw && configuredRaw.toLowerCase() !== 'auto') {
    if (!isAdmin) return null;
    if (isTailcatLink(configuredRaw) && runtime) {
      const fwdUrl = await runtime.tailcatForwarder.resolve(configuredRaw);
      if (fwdUrl) {
        return { kind: 'http', url: fwdUrl, transport: 'tailcat', tailcatLink: configuredRaw };
      }
      return null;
    }
    const explicit = isAllowedUpstreamUrl(configuredRaw);
    return explicit ? { kind: 'http', url: explicit, transport: 'legacy-proxy' } : null;
  }

  // Tier 2: Connected controlled desktop machines for this user
  if (runtime && userId) {
    if (preferredMachineId === 'host-local') {
      if (!isAdmin) return null;
      const localUrl = await runtime.getLocalProxyUrl();
      if (localUrl) {
        return { kind: 'http', url: localUrl, transport: 'local-hub', machineId: 'host-local', label: 'Host 本机' };
      }
    } else {
      const session = runtime.tunnelHub.getSession(
        userId,
        preferredMachineId,
        Boolean(opts?.allowMachineFallback),
      );
      if (session) {
        // Default to the already-open RokBot WS tunnel (rides inside the fast main Tailcat relay).
        // Only spawn a standalone Tailcat forwarder when callers explicitly require a direct HTTP base URL.
        if (opts?.preferDirectHttp && session.info.tailcatLink && runtime.tailcatForwarder.isAvailable()) {
          const fwdUrl = await runtime.tailcatForwarder.resolve(session.info.tailcatLink, 2_500);
          if (fwdUrl) {
            return {
              kind: 'http',
              url: fwdUrl,
              transport: 'tailcat',
              machineId: session.info.machineId,
              label: session.info.label,
              tailcatLink: session.info.tailcatLink,
            };
          }
        }
        return {
          kind: 'tunnel',
          session,
          transport: 'tunnel',
          machineId: session.info.machineId,
          label: session.info.label,
          tailcatLink: session.info.tailcatLink,
        };
      }
    }
  }

  // Tiers 3 & 4 expose Host machine Antigravity Hub / local loopback proxy -> strictly admin-only
  if (!isAdmin) return null;

  // Tier 3: Auto-discover Antigravity Desktop Hub directly on this Host machine
  if (runtime) {
    const localUrl = await runtime.getLocalProxyUrl();
    if (localUrl) {
      return { kind: 'http', url: localUrl, transport: 'local-hub', machineId: 'host-local', label: 'Host 本机' };
    }
  }

  // Tier 4: Legacy standalone proxy fallback (127.0.0.1:55999 / host.docker.internal:55999)
  const legacyUrl = await resolveAgyUpstreamUrl(config);
  return legacyUrl ? { kind: 'http', url: legacyUrl, transport: 'legacy-proxy' } : null;
}

export async function resolveAgyUpstreamUrl(config: Record<string, unknown>): Promise<string | null> {
  const configuredRaw = typeof config.upstreamUrl === 'string' ? config.upstreamUrl.trim() : '';
  const explicit = configuredRaw && configuredRaw.toLowerCase() !== 'auto' ? isAllowedUpstreamUrl(configuredRaw) : null;
  if (configuredRaw && configuredRaw.toLowerCase() !== 'auto') {
    return explicit;
  }
  const envUrl = process.env.ROKBOT_AGY_REMOTE_URL?.trim();
  if (envUrl) {
    const allowed = isAllowedUpstreamUrl(envUrl);
    if (allowed) return allowed;
  }

  const cacheKey = 'auto';
  if (cachedUpstream && cachedUpstream.key === cacheKey && cachedUpstream.exp > Date.now()) {
    return cachedUpstream.url;
  }

  for (const candidate of DEFAULT_CANDIDATES) {
    try {
      const res = await httpGetJson(candidate, '/__agy_health', PROBE_TIMEOUT_MS);
      if (res.status >= 200 && res.status < 300 && res.data.ok === true) {
        cachedUpstream = { key: cacheKey, url: candidate, exp: Date.now() + HEALTH_CACHE_TTL_MS };
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export async function fetchAgyHealth(
  config: Record<string, unknown>,
  runtime?: AgyRuntimeContext,
  userId?: string,
  preferredMachineId?: string | null,
  userRole: 'admin' | 'member' = 'member',
): Promise<AgyRemoteHealth> {
  const machines = await listAgyMachines(runtime, userId, userRole);
  const target = await resolveAgyTarget(config, runtime, userId, preferredMachineId, { userRole });
  if (!target) {
    return {
      online: false,
      upstreamUrl: null,
      transport: null,
      machineId: null,
      label: null,
      tailcatLink: null,
      hubOnline: false,
      hubPid: null,
      hubPort: null,
      runningCount: 0,
      caffeinate: { enabled: false, pid: null, since: null },
      version: null,
      machines,
      error: '未检测到在线的反重力托管端或本机 Antigravity Hub',
    };
  }
  try {
    const res =
      target.kind === 'tunnel' && runtime
        ? await runtime.tunnelHub.fetchJson(target.session, 'GET', '/__agy_health', undefined, 6_000)
        : await httpGetJson((target as { url: string }).url, '/__agy_health', 2_500);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`);
    }
    const caff = (res.data.caffeinate ?? {}) as Record<string, unknown>;
    const baseHealth: AgyRemoteHealth = {
      online: true,
      upstreamUrl: target.kind === 'http' ? target.url : `tunnel://${target.machineId}`,
      transport: target.transport,
      machineId: target.machineId ?? null,
      label: target.label ?? null,
      tailcatLink: target.tailcatLink ?? null,
      hubOnline: Boolean(res.data.hubOnline),
      hubPid: typeof res.data.hubPid === 'number' ? res.data.hubPid : null,
      hubPort: typeof res.data.hubPort === 'number' ? res.data.hubPort : null,
      runningCount: typeof res.data.runningCount === 'number' ? res.data.runningCount : 0,
      caffeinate: {
        enabled: Boolean(caff.enabled),
        pid: typeof caff.pid === 'number' ? caff.pid : null,
        since: typeof caff.since === 'number' ? caff.since : null,
      },
      version: typeof res.data.version === 'string' ? res.data.version : null,
      machines,
    };
    if (target.kind === 'http' && baseHealth.hubOnline) {
      try {
        const enriched = await getAgyEnrichedStatus(target.url, { mountPrefix: AGY_REMOTE_MOUNT_PREFIX });
        baseHealth.runningCount = Math.max(baseHealth.runningCount, enriched.runningCount);
        baseHealth.waitingCount = enriched.waitingCount ?? 0;
        baseHealth.runningTasks = enriched.runningTasks;
        baseHealth.waitingTasks = enriched.waitingTasks;
        baseHealth.recentTasks = enriched.recentTasks;
      } catch {
        // enrichment is best-effort
      }
    }
    return baseHealth;
  } catch (err) {
    invalidateAgyUpstreamCache();
    if (
      target.kind === 'tunnel' &&
      target.session.ws.readyState === target.session.ws.OPEN &&
      Date.now() - target.session.info.lastHeartbeatMs < 45_000
    ) {
      return {
        online: true,
        upstreamUrl: `tunnel://${target.machineId}`,
        transport: 'tunnel',
        machineId: target.machineId,
        label: target.label,
        tailcatLink: target.tailcatLink,
        hubOnline: target.session.info.hubOnline,
        hubPid: target.session.info.hubPid,
        hubPort: target.session.info.hubPort,
        runningCount: target.session.info.runningCount,
        caffeinate: target.session.info.caffeinate,
        version: null,
        machines,
      };
    }
    return {
      online: false,
      upstreamUrl: target.kind === 'http' ? target.url : `tunnel://${target.machineId}`,
      transport: target.transport,
      machineId: target.machineId ?? null,
      label: target.label ?? null,
      tailcatLink: target.tailcatLink ?? null,
      hubOnline: false,
      hubPid: null,
      hubPort: null,
      runningCount: 0,
      caffeinate: { enabled: false, pid: null, since: null },
      version: null,
      machines,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function toggleAgyCaffeinate(
  config: Record<string, unknown>,
  enabled?: boolean,
  runtime?: AgyRuntimeContext,
  userId?: string,
  preferredMachineId?: string | null,
  userRole: 'admin' | 'member' = 'member',
): Promise<{ ok: boolean; enabled: boolean; pid: number | null; since: number | null; error?: string }> {
  const target = await resolveAgyTarget(config, runtime, userId, preferredMachineId, { userRole });
  if (!target) {
    return { ok: false, enabled: false, pid: null, since: null, error: 'agy-remote unreachable' };
  }
  if (userRole !== 'admin' && (target.transport === 'local-hub' || target.transport === 'legacy-proxy')) {
    return { ok: false, enabled: false, pid: null, since: null, error: 'admin permission required' };
  }
  try {
    let nextEnabled = enabled;
    if (nextEnabled === undefined) {
      const cur =
        target.kind === 'tunnel' && runtime
          ? await runtime.tunnelHub.fetchJson(target.session, 'GET', '/__agy_caffeinate', undefined, 3_000)
          : await httpGetJson((target as { url: string }).url, '/__agy_caffeinate', 2_500);
      nextEnabled = !Boolean(cur.data.enabled);
    }
    const res =
      target.kind === 'tunnel' && runtime
        ? await runtime.tunnelHub.fetchJson(target.session, 'POST', '/__agy_caffeinate', { enabled: nextEnabled }, 3_500)
        : await httpPostJson((target as { url: string }).url, '/__agy_caffeinate', { enabled: nextEnabled });
    return {
      ok: res.status >= 200 && res.status < 300,
      enabled: Boolean(res.data.enabled),
      pid: typeof res.data.pid === 'number' ? res.data.pid : null,
      since: typeof res.data.since === 'number' ? res.data.since : null,
    };
  } catch (err) {
    invalidateAgyUpstreamCache();
    return {
      ok: false,
      enabled: false,
      pid: null,
      since: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function discoverAgyLanPorts(
  config: Record<string, unknown>,
  runtime?: AgyRuntimeContext,
  userId?: string,
  preferredMachineId?: string | null,
  userRole: 'admin' | 'member' = 'member',
): Promise<{ ok: boolean; ports: AgyRemotePortEntry[]; error?: string }> {
  const target = await resolveAgyTarget(config, runtime, userId, preferredMachineId, { userRole });
  if (!target) {
    return { ok: false, ports: [], error: 'agy-remote unreachable' };
  }
  if (userRole !== 'admin' && (target.transport === 'local-hub' || target.transport === 'legacy-proxy')) {
    return { ok: false, ports: [], error: 'admin permission required' };
  }
  try {
    const res =
      target.kind === 'tunnel' && runtime
        ? await runtime.tunnelHub.fetchJson(target.session, 'GET', '/__agy_lan/ports', undefined, 4_000)
        : await httpGetJson((target as { url: string }).url, '/__agy_lan/ports', 3_000);
    const ports = Array.isArray(res.data.ports) ? (res.data.ports as AgyRemotePortEntry[]) : [];
    return { ok: res.status >= 200 && res.status < 300, ports };
  } catch (err) {
    return { ok: false, ports: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export async function testAgyPush(
  config: Record<string, unknown>,
  runtime?: AgyRuntimeContext,
  userId?: string,
  preferredMachineId?: string | null,
  userRole: 'admin' | 'member' = 'member',
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const target = await resolveAgyTarget(config, runtime, userId, preferredMachineId, { userRole });
  if (!target) {
    return { ok: false, error: 'agy-remote unreachable' };
  }
  try {
    const res =
      target.kind === 'tunnel' && runtime
        ? await runtime.tunnelHub.fetchJson(target.session, 'POST', '/__agy_push/test', {}, 4_000)
        : await httpPostJson((target as { url: string }).url, '/__agy_push/test', {});
    return { ok: res.status >= 200 && res.status < 300, data: res.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function appendMachineQuery(rawPath: string, machineId?: string | null): string {
  const m = typeof machineId === 'string' ? machineId.trim() : '';
  if (!m) return rawPath;
  const hashIdx = rawPath.indexOf('#');
  const basePart = hashIdx >= 0 ? rawPath.slice(0, hashIdx) : rawPath;
  const hashPart = hashIdx >= 0 ? rawPath.slice(hashIdx) : '';
  if (/[?&]machine=/.test(basePart)) return rawPath;
  return `${basePart}${basePart.includes('?') ? '&' : '?'}machine=${encodeURIComponent(m)}${hashPart}`;
}

function getMachineFromReferer(refererHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(refererHeader) ? refererHeader[0] : refererHeader;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw);
    if (u.pathname !== AGY_REMOTE_MOUNT_PREFIX && !u.pathname.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
      return null;
    }
    return u.searchParams.get('machine')?.trim() || null;
  } catch {
    return null;
  }
}

export function buildAgyMountShimScript(
  mountPrefix = AGY_REMOTE_MOUNT_PREFIX,
  defaultLang = 'zh',
  machineId?: string | null,
): string {
  const safePrefix = JSON.stringify(mountPrefix);
  const safeLang = JSON.stringify(defaultLang === 'en' ? 'en' : 'zh');
  const safeMachine = JSON.stringify(typeof machineId === 'string' ? machineId.trim() : '');
  return `<script>(function(){
  if (window.__rokbotAgyMountShim) return;
  window.__rokbotAgyMountShim = true;
  var BASE = ${safePrefix};
  var DEFAULT_LANG = ${safeLang};

  // Seed default language cookie and sync RokBot theme/lang query params + live postMessage updates
  var INIT_MACHINE = ${safeMachine};
  var inIframe = false;
  try { inIframe = window.self !== window.top; } catch (e) { inIframe = true; }
  var isSecureOrLoopback =
    location.protocol === 'https:' ||
    location.hostname === '127.0.0.1' ||
    location.hostname === 'localhost' ||
    location.hostname === '[::1]';
  var upgradeIframeCookie = function (raw) {
    if (!inIframe || !isSecureOrLoopback || typeof raw !== 'string') return raw;
    var s = raw.replace(/;\\s*SameSite=[^;]*/gi, '');
    s += '; SameSite=None';
    if (!/;\\s*Secure\\b/i.test(s)) s += '; Secure';
    return s;
  };
  var cookieSameSite = (inIframe && isSecureOrLoopback) ? '; SameSite=None; Secure' : '; SameSite=Lax';
  if (inIframe && isSecureOrLoopback) {
    try {
      var cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
      if (cookieDesc && cookieDesc.get && cookieDesc.set && cookieDesc.configurable) {
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          enumerable: true,
          get: function () { return cookieDesc.get.call(this); },
          set: function (val) { return cookieDesc.set.call(this, upgradeIframeCookie(String(val))); }
        });
      }
    } catch (e) {}
  }
  function applyBootTheme(theme) {
    if (theme !== 'dark' && theme !== 'light') return;
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.style.colorScheme = theme;
    var bg = theme === 'dark' ? '#0f1115' : '#f5f5f7';
    var fg = theme === 'dark' ? '#d1d5db' : '#374151';
    var styleId = 'rokbot-agy-theme-boot';
    var styleEl = document.getElementById(styleId);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent =
      'html,body,#root{background:' + bg + '!important;color:' + fg + '!important;}' +
      '#__agy_boot{background:' + bg + '!important;color:' + fg + '!important;}';
  }
  try {
    var initParams = new URL(location.href).searchParams;
    INIT_MACHINE = initParams.get('machine') || INIT_MACHINE;
    var initTheme = initParams.get('theme') || initParams.get('hostTheme');
    if (initTheme === 'dark' || initTheme === 'light') {
      applyBootTheme(initTheme);
    }
    var initLang = initParams.get('lang');
    var effectiveLang = (initLang === 'en' || initLang === 'zh') ? initLang : DEFAULT_LANG;
    if (initLang === 'en' || initLang === 'zh' || !/(?:^|;\\s*)agy_lang=(?:en|zh)\\b/.test(document.cookie || '')) {
      document.cookie = 'agy_lang=' + effectiveLang + '; Path=' + BASE + cookieSameSite + '; Max-Age=31536000';
      document.cookie = 'agy_lang=' + effectiveLang + '; Path=/' + cookieSameSite + '; Max-Age=31536000';
    }
    window.addEventListener('message', function (ev) {
      var d = ev && ev.data;
      if (!d || d.type !== 'rokbot:theme') return;
      if (d.theme === 'dark' || d.theme === 'light') {
        applyBootTheme(d.theme);
      }
      if (d.lang === 'en' || d.lang === 'zh') {
        document.cookie = 'agy_lang=' + d.lang + '; Path=' + BASE + cookieSameSite + '; Max-Age=31536000';
        document.cookie = 'agy_lang=' + d.lang + '; Path=/' + cookieSameSite + '; Max-Age=31536000';
      }
    });
  } catch (e) {}

  // Save unbound/native history methods BEFORE wrapping so we can strip/restore BASE cleanly.
  var origPushState = window.history && window.history.pushState ? window.history.pushState.bind(window.history) : null;
  var origReplaceState = window.history && window.history.replaceState ? window.history.replaceState.bind(window.history) : null;

  function stripBase(p) {
    if (typeof p !== 'string' || !p) return '/';
    if (p === BASE) return '/';
    if (p.indexOf(BASE + '/') === 0) return p.slice(BASE.length) || '/';
    return p;
  }

  var isEmbeddedSurface = false;
  try {
    var ua = navigator.userAgent || '';
    isEmbeddedSurface = (window.self !== window.top) ||
      Boolean(window.WebViewDownloadBridge) ||
      Boolean(window.webkit && window.webkit.messageHandlers) ||
      /RokBot|Android|iPhone|iPad|iPod/i.test(ua) ||
      ua.indexOf('; wv)') >= 0;
  } catch (e) {
    isEmbeddedSurface = true;
  }

  // Strip one-time ?ticket=... AND handoff query params AND the BASE mount prefix before Antigravity's router boots
  // so it sees '/' instead of '/plugins/agy-remote/' (avoiding '/plugins/:id' route mismatch).
  var INIT_HANDOFF_PROMPT = '';
  var INIT_HANDOFF_ID = '';
  try {
    var cur = new URL(location.href);
    INIT_HANDOFF_PROMPT = cur.searchParams.get('prompt') || '';
    INIT_HANDOFF_ID = cur.searchParams.get('handoffId') || '';
    cur.searchParams.delete('ticket');
    cur.searchParams.delete('prompt');
    cur.searchParams.delete('handoffId');
    var appPath = stripBase(cur.pathname);
    var clean = appPath + (cur.search || '') + (cur.hash || '');
    if (origReplaceState) {
      origReplaceState(window.history.state, '', clean);
    }
  } catch (e) {}

  // RokBot Handoff auto-prefill + resilient floating banner fallback
  var lastPrefillKey = '';
  var activePrefillPrompt = '';
  var activePrefillId = '';
  var prefillObserver = null;
  var prefillTimer = null;

  function findComposerInput() {
    var candidates = [];
    var tas = document.querySelectorAll('textarea:not([disabled]):not([readonly])');
    for (var i = 0; i < tas.length; i++) {
      var r = tas[i].getBoundingClientRect();
      if (r.width >= 80 && r.height >= 20) candidates.push(tas[i]);
    }
    if (candidates.length > 0) return candidates[candidates.length - 1];
    var ces = document.querySelectorAll('[contenteditable="true"][role="textbox"], [contenteditable="true"]');
    for (var j = 0; j < ces.length; j++) {
      var rc = ces[j].getBoundingClientRect();
      if (rc.width >= 80 && rc.height >= 20) candidates.push(ces[j]);
    }
    return candidates.length > 0 ? candidates[candidates.length - 1] : null;
  }

  function fillComposerElement(el, text) {
    if (!el || !text) return false;
    try {
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(el, text);
        else el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      if (el.isContentEditable) {
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        var ok = false;
        try { ok = document.execCommand('insertText', false, text); } catch (e) {}
        if (!ok) {
          el.textContent = text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
        return true;
      }
    } catch (e) {}
    return false;
  }

  function removeHandoffBanner() {
    var old = document.getElementById('rokbot-handoff-bar');
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  function showHandoffBanner(prompt, handoffId, filled) {
    try {
      if (!document.body) return;
      removeHandoffBanner();
      var bar = document.createElement('div');
      bar.id = 'rokbot-handoff-bar';
      var isDark = document.documentElement.classList.contains('dark') || document.documentElement.dataset.theme === 'dark';
      bar.setAttribute('style', [
        'position:fixed',
        'top:12px',
        'right:12px',
        'z-index:2147483000',
        'display:flex',
        'align-items:center',
        'gap:8px',
        'max-width:min(460px,calc(100vw - 24px))',
        'padding:8px 10px',
        'border-radius:12px',
        'font:12.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif',
        'box-shadow:0 8px 28px rgba(0,0,0,.18)',
        'border:1px solid ' + (isDark ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.12)'),
        'background:' + (isDark ? 'rgba(24,27,34,.96)' : 'rgba(255,255,255,.97)'),
        'color:' + (isDark ? '#f3f4f6' : '#111827'),
      ].join(';'));

      var label = document.createElement('span');
      label.textContent = (filled ? '已填入交接上下文' : '交接上下文已就绪') + (handoffId ? ' (' + handoffId + ')' : '');
      label.setAttribute('style', 'font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;');

      var btnStyle = 'appearance:none;border:none;border-radius:8px;padding:4px 9px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;';
      var fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.textContent = '填入输入框';
      fillBtn.setAttribute('style', btnStyle + 'background:#2563eb;color:#fff;');
      fillBtn.onclick = function () {
        var el = findComposerInput();
        if (el && fillComposerElement(el, prompt)) {
          label.textContent = '已填入交接上下文' + (handoffId ? ' (' + handoffId + ')' : '');
        }
      };

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = '复制';
      copyBtn.setAttribute('style', btnStyle + 'background:' + (isDark ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.08)') + ';color:inherit;');
      copyBtn.onclick = function () {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(prompt).then(function () { copyBtn.textContent = '已复制'; });
          } else {
            var tmp = document.createElement('textarea');
            tmp.value = prompt;
            document.body.appendChild(tmp);
            tmp.select();
            document.execCommand('copy');
            document.body.removeChild(tmp);
            copyBtn.textContent = '已复制';
          }
        } catch (e) {}
      };

      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.setAttribute('style', btnStyle + 'background:transparent;color:inherit;opacity:.7;padding:2px 6px;font-size:15px;');
      closeBtn.onclick = removeHandoffBanner;

      bar.appendChild(label);
      bar.appendChild(fillBtn);
      bar.appendChild(copyBtn);
      bar.appendChild(closeBtn);
      document.body.appendChild(bar);
    } catch (e) {}
  }

  function stopPrefillWatch() {
    if (prefillObserver) { try { prefillObserver.disconnect(); } catch (e) {} prefillObserver = null; }
    if (prefillTimer) { clearInterval(prefillTimer); prefillTimer = null; }
  }

  function applyRokbotPrefill(prompt, handoffId, nonce) {
    if (!prompt || typeof prompt !== 'string') return;
    var key = String(nonce || '') + '|' + String(handoffId || '') + '|' + prompt.slice(0, 64);
    if (key && key === lastPrefillKey) return;
    lastPrefillKey = key;
    activePrefillPrompt = prompt;
    activePrefillId = String(handoffId || '');
    stopPrefillWatch();

    var tryFill = function () {
      var el = findComposerInput();
      if (el && fillComposerElement(el, activePrefillPrompt)) {
        stopPrefillWatch();
        showHandoffBanner(activePrefillPrompt, activePrefillId, true);
        return true;
      }
      return false;
    };

    if (tryFill()) return;
    showHandoffBanner(activePrefillPrompt, activePrefillId, false);
    var startedAt = Date.now();
    try {
      prefillObserver = new MutationObserver(function () {
        if (tryFill()) return;
        if (Date.now() - startedAt > 8000) stopPrefillWatch();
      });
      if (document.documentElement) {
        prefillObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch (e) {}
    prefillTimer = setInterval(function () {
      if (tryFill() || Date.now() - startedAt > 8000) stopPrefillWatch();
    }, 350);
  }

  window.addEventListener('message', function (ev) {
    var d = ev && ev.data;
    if (!d || d.type !== 'rokbot:prefill-prompt') return;
    if (typeof d.prompt === 'string' && d.prompt.trim()) {
      applyRokbotPrefill(d.prompt, d.handoffId || '', d.nonce || Date.now());
    }
  });

  if (INIT_HANDOFF_PROMPT) {
    var bootPrefill = function () { applyRokbotPrefill(INIT_HANDOFF_PROMPT, INIT_HANDOFF_ID, 'init'); };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { setTimeout(bootPrefill, 150); }, { once: true });
    } else {
      setTimeout(bootPrefill, 150);
    }
  }

  // Keep browser Back/Forward aligned with the SPA router's unprefixed routes.
  window.addEventListener('popstate', function () {
    try {
      if (origReplaceState && (location.pathname === BASE || location.pathname.indexOf(BASE + '/') === 0)) {
        var stripped = stripBase(location.pathname) + (location.search || '') + (location.hash || '');
        origReplaceState(window.history.state, '', stripped);
        if (!isEmbeddedSurface) {
          Promise.resolve().then(function () {
            try {
              var now = location.pathname + (location.search || '') + (location.hash || '');
              var prefixed = prefixPath(now);
              if (prefixed !== now) origReplaceState(window.history.state, '', prefixed);
            } catch (e) {}
          });
        }
      }
    } catch (e) {}
  });

  function prefixPath(p) {
    if (typeof p !== 'string' || !p) return p;
    if (p.charAt(0) !== '/' || p.indexOf('//') === 0) return p;
    if (p === BASE || p.indexOf(BASE + '/') === 0 || p.indexOf(BASE + '?') === 0) return p;
    return BASE + p;
  }

  function appendMachine(p) {
    if (!INIT_MACHINE || typeof p !== 'string' || !p) return p;
    var hashIdx = p.indexOf('#');
    var basePart = hashIdx >= 0 ? p.slice(0, hashIdx) : p;
    var hashPart = hashIdx >= 0 ? p.slice(hashIdx) : '';
    if (basePart !== BASE && basePart.indexOf(BASE + '/') !== 0 && basePart.indexOf(BASE + '?') !== 0) {
      return p;
    }
    if (/[?&]machine=/.test(basePart)) return p;
    return basePart + (basePart.indexOf('?') >= 0 ? '&' : '?') + 'machine=' + encodeURIComponent(INIT_MACHINE) + hashPart;
  }

  function mapUrl(u) {
    try {
      if (typeof u !== 'string' || !u) return null;
      if (/^(?:data:|blob:|mailto:|tel:|javascript:|#)/i.test(u)) return null;
      if (u.charAt(0) === '/' && u.indexOf('//') !== 0) {
        var np = appendMachine(prefixPath(u));
        return np !== u ? np : null;
      }
      var abs = new URL(u, location.href);
      if (abs.origin === location.origin) {
        var origRel = abs.pathname + abs.search + abs.hash;
        var mapped = appendMachine(prefixPath(origRel));
        if (mapped !== origRel) {
          return location.origin + mapped;
        }
      }
    } catch (e) {}
    return null;
  }

  function mapWsUrl(u) {
    try {
      var abs = new URL(String(u), location.href);
      if ((abs.protocol === 'ws:' || abs.protocol === 'wss:') && abs.host === location.host) {
        var origRel = abs.pathname + abs.search + abs.hash;
        var mapped = appendMachine(prefixPath(origRel));
        if (mapped !== origRel) {
          return abs.protocol + '//' + abs.host + mapped;
        }
      }
    } catch (e) {}
    return null;
  }

  function patchSrcdoc(v) {
    try {
      var s = typeof v === 'string' ? v : String(v || '');
      return s
        .replace(/(["'])\\/__agy_brain\\//g, '$1' + BASE + '/__agy_brain/')
        .replace(/(["'])\\/__lan\\//g, '$1' + BASE + '/__lan/');
    } catch (e) {
      return v;
    }
  }

  function patchProp(Ctor, prop, transform) {
    try {
      if (!Ctor || !Ctor.prototype) return;
      var d = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
      if (!d || !d.set) return;
      Object.defineProperty(Ctor.prototype, prop, {
        get: d.get,
        set: function (v) {
          return d.set.call(this, transform(v));
        },
        configurable: true
      });
    } catch (e) {}
  }

  var rewriteVal = function (v) { var n = mapUrl(String(v)); return n || v; };
  patchProp(window.HTMLImageElement, 'src', rewriteVal);
  patchProp(window.HTMLScriptElement, 'src', rewriteVal);
  patchProp(window.HTMLLinkElement, 'href', rewriteVal);
  patchProp(window.HTMLMediaElement, 'src', rewriteVal);
  patchProp(window.HTMLSourceElement, 'src', rewriteVal);
  patchProp(window.HTMLIFrameElement, 'src', rewriteVal);
  patchProp(window.HTMLTrackElement, 'src', rewriteVal);
  patchProp(window.HTMLObjectElement, 'data', rewriteVal);
  patchProp(window.HTMLEmbedElement, 'src', rewriteVal);
  patchProp(window.HTMLIFrameElement, 'srcdoc', patchSrcdoc);

  try {
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (k, v) {
      var kl = String(k).toLowerCase();
      if (kl === 'srcdoc') return origSetAttr.call(this, k, patchSrcdoc(v));
      if (kl === 'src' || kl === 'href' || kl === 'poster' || kl === 'data' || kl === 'action') {
        var n = mapUrl(String(v));
        if (n) v = n;
      }
      return origSetAttr.call(this, k, v);
    };
  } catch (e) {}

  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string') {
          var nf = mapUrl(input);
          if (nf) return origFetch.call(window, nf, init);
        } else if (typeof URL !== 'undefined' && input instanceof URL) {
          var nu = mapUrl(input.href);
          if (nu) return origFetch.call(window, nu, init);
        } else if (typeof Request !== 'undefined' && input instanceof Request) {
          var nr = mapUrl(input.url);
          if (nr) return origFetch.call(window, new Request(nr, input), init);
        }
      } catch (e) {}
      return origFetch.apply(window, arguments);
    };
  }

  var OrigXHR = window.XMLHttpRequest;
  if (OrigXHR && OrigXHR.prototype && OrigXHR.prototype.open) {
    var origOpen = OrigXHR.prototype.open;
    OrigXHR.prototype.open = function () {
      try {
        if (typeof arguments[1] === 'string') {
          var nx = mapUrl(arguments[1]);
          if (nx) arguments[1] = nx;
        }
      } catch (e) {}
      return origOpen.apply(this, arguments);
    };
  }

  var OrigES = window.EventSource;
  if (OrigES) {
    var WrappedES = function (url, conf) {
      try {
        var nes = mapUrl(String(url));
        if (nes) url = nes;
      } catch (e) {}
      return conf !== undefined ? new OrigES(url, conf) : new OrigES(url);
    };
    WrappedES.prototype = OrigES.prototype;
    WrappedES.CONNECTING = OrigES.CONNECTING;
    WrappedES.OPEN = OrigES.OPEN;
    WrappedES.CLOSED = OrigES.CLOSED;
    window.EventSource = WrappedES;
  }

  var OrigWS = window.WebSocket;
  if (OrigWS) {
    var WrappedWS = function (url, protos) {
      try {
        var nw = mapWsUrl(url);
        if (nw) url = nw;
      } catch (e) {}
      return protos !== undefined ? new OrigWS(url, protos) : new OrigWS(url);
    };
    WrappedWS.prototype = OrigWS.prototype;
    WrappedWS.CONNECTING = OrigWS.CONNECTING;
    WrappedWS.OPEN = OrigWS.OPEN;
    WrappedWS.CLOSING = OrigWS.CLOSING;
    WrappedWS.CLOSED = OrigWS.CLOSED;
    window.WebSocket = WrappedWS;
  }

  if (navigator.serviceWorker && navigator.serviceWorker.register) {
    var origSwReg = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = function (scriptUrl, opts) {
      try {
        var mappedScript = mapUrl(String(scriptUrl)) || scriptUrl;
        var nextOpts = opts ? Object.assign({}, opts) : {};
        nextOpts.scope = BASE + '/';
        return origSwReg(mappedScript, nextOpts);
      } catch (e) {
        return origSwReg(scriptUrl, opts);
      }
    };
  }

  try {
    function normalizeHistoryUrl(url) {
      if (url === undefined || url === null) return url;
      var s = String(url);
      if (isEmbeddedSurface) {
        if (s === BASE || s.indexOf(BASE + '/') === 0) return stripBase(s);
        try {
          var parsed = new URL(s, location.href);
          if (parsed.origin === location.origin && (parsed.pathname === BASE || parsed.pathname.indexOf(BASE + '/') === 0)) {
            return stripBase(parsed.pathname) + (parsed.search || '') + (parsed.hash || '');
          }
        } catch (e) {}
        return url;
      }
      return mapUrl(s) || url;
    }
    if (origPushState) {
      window.history.pushState = function (state, title, url) {
        return origPushState(state, title, normalizeHistoryUrl(url));
      };
    }
    if (origReplaceState) {
      window.history.replaceState = function (state, title, url) {
        return origReplaceState(state, title, normalizeHistoryUrl(url));
      };
    }
  } catch (e) {}

  // Restore BASE prefix in top-level desktop address bar only after Antigravity finishes booting,
  // so F5 stays mounted without racing the SPA router or breaking embedded mobile WebViews/iframes.
  if (!isEmbeddedSurface) {
    window.addEventListener('load', function () {
      var attempts = 0;
      var maxAttempts = 67; // ~20s at 300ms
      var restorePrefix = function () {
        try {
          if (!origReplaceState) return;
          if (location.pathname === BASE || location.pathname.indexOf(BASE + '/') === 0) return;
          var now = location.pathname + (location.search || '') + (location.hash || '');
          var prefixed = prefixPath(now);
          if (prefixed !== now) origReplaceState(window.history.state, '', prefixed);
        } catch (e) {}
      };
      var pollBoot = function () {
        attempts++;
        var bootEl = document.getElementById('__agy_boot');
        var rootEl = document.getElementById('root');
        var rootReady = Boolean(rootEl && rootEl.childElementCount > 0);
        if (!bootEl && rootReady) {
          setTimeout(restorePrefix, 1000);
          return;
        }
        if (attempts < maxAttempts) {
          setTimeout(pollBoot, 300);
        }
      };
      setTimeout(pollBoot, 300);
    });
  }

  try {
    var origWinOpen = window.open;
    if (origWinOpen) {
      window.open = function (u, t, f) {
        var mapped = typeof u === 'string' ? mapUrl(u) : null;
        return origWinOpen.call(window, mapped || u, t, f);
      };
    }
  } catch (e) {}

  try {
    var origAnchorClick = window.HTMLAnchorElement && window.HTMLAnchorElement.prototype && window.HTMLAnchorElement.prototype.click;
    if (origAnchorClick) {
      window.HTMLAnchorElement.prototype.click = function () {
        try {
          var rawHref = this.getAttribute('href');
          if (rawHref) {
            var mappedHref = mapUrl(rawHref);
            if (mappedHref && mappedHref !== rawHref) {
              origSetAttr.call(this, 'href', mappedHref);
            }
          }
        } catch (e) {}
        return origAnchorClick.apply(this, arguments);
      };
    }
    document.addEventListener('click', function (ev) {
      try {
        var target = ev.target;
        var a = target && target.closest ? target.closest('a[href]') : null;
        if (!a) return;
        if (a.hasAttribute('download') || a.getAttribute('target') === '_blank') {
          var rawHref = a.getAttribute('href');
          if (rawHref) {
            var mappedHref = mapUrl(rawHref);
            if (mappedHref && mappedHref !== rawHref) {
              origSetAttr.call(a, 'href', mappedHref);
            }
          }
        }
      } catch (e) {}
    }, true);
  } catch (e) {}

  try {
    if (navigator.sendBeacon) {
      var origSendBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        try {
          var mappedBeacon = typeof url === 'string' ? mapUrl(url) : null;
          return origSendBeacon(mappedBeacon || url, data);
        } catch (e) {
          return origSendBeacon(url, data);
        }
      };
    }
  } catch (e) {}

  try {
    document.addEventListener('submit', function (ev) {
      var form = ev.target;
      if (!form || form.tagName !== 'FORM') return;
      var act = form.getAttribute('action');
      if (act && act.charAt(0) === '/') {
        var mapped = prefixPath(act);
        if (mapped !== act) form.setAttribute('action', mapped);
      }
    }, true);
  } catch (e) {}
})();</script>`;
}

export function rewriteAgyHtml(
  html: string,
  mountPrefix = AGY_REMOTE_MOUNT_PREFIX,
  defaultLang = 'zh',
  machineId?: string | null,
): string {
  const escapedPrefix = mountPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/^\\\//, '');
  const attrRe = new RegExp(`(\\b(?:src|href|action|poster|data-src)\\s*=\\s*)(["'])\\/(?!\\/|${escapedPrefix}\\/)([^"']*)\\2`, 'gi');
  let out = html.replace(attrRe, (_m, attr: string, quote: string, rest: string) => {
    return `${attr}${quote}${appendMachineQuery(`${mountPrefix}/${rest}`, machineId)}${quote}`;
  });
  out = out.replace(/url\((["']?)\/(?!\/|plugins\/agy-remote\/)([^)"']+)\1\)/gi, (_m, q: string, rest: string) => {
    return `url(${q}${appendMachineQuery(`${mountPrefix}/${rest}`, machineId)}${q})`;
  });
  const shim = buildAgyMountShimScript(mountPrefix, defaultLang, machineId);
  const headMatch = /<head[^>]*>/i.exec(out);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    out = out.slice(0, idx) + shim + out.slice(idx);
  } else {
    out = shim + out;
  }
  return out;
}

function rewriteManifestJson(raw: string, mountPrefix = AGY_REMOTE_MOUNT_PREFIX, machineId?: string | null): string {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const fixPath = (val: unknown): unknown => {
      if (typeof val !== 'string' || !val.startsWith('/') || val.startsWith('//')) return val;
      if (val === mountPrefix || val.startsWith(`${mountPrefix}/`)) return appendMachineQuery(val, machineId);
      return appendMachineQuery(`${mountPrefix}${val}`, machineId);
    };
    if (obj.start_url !== undefined) obj.start_url = fixPath(obj.start_url);
    if (obj.scope !== undefined) obj.scope = `${mountPrefix}/`;
    if (Array.isArray(obj.icons)) {
      obj.icons = obj.icons.map((ic) => {
        if (ic && typeof ic === 'object') {
          const copy = { ...(ic as Record<string, unknown>) };
          if (copy.src !== undefined) copy.src = fixPath(copy.src);
          return copy;
        }
        return ic;
      });
    }
    return JSON.stringify(obj);
  } catch {
    return raw;
  }
}

function renderAgyOfflineHtml(error?: string): string {
  const safeErr = error ? String(error).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>反重力远程 · 未连接</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font:14px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#f5f5f7;color:#111}
  .card{max-width:420px;width:100%;background:#fff;border:1px solid #e5e5ea;border-radius:18px;padding:28px 24px;text-align:center}
  h1{margin:0 0 8px;font-size:18px}
  p{margin:0 0 16px;color:#666;font-size:13px}
  code{font-family:ui-monospace,Menlo,monospace;font-size:12px;background:#f0f0f3;padding:2px 6px;border-radius:6px}
  button{height:38px;padding:0 18px;border:none;border-radius:999px;background:#111;color:#fff;font-weight:600;cursor:pointer}
  @media (prefers-color-scheme:dark){
    body{background:#0c0c0e;color:#f5f5f7}
    .card{background:#16161a;border-color:#2a2a30}
    p{color:#9ca3af}
    code{background:#232329}
    button{background:#f5f5f7;color:#111}
  }
</style>
</head>
<body>
  <div class="card">
    <h1>未检测到在线的反重力托管端</h1>
    <p>RokBot 会自动发现被控电脑上的 Antigravity 端口，并通过 Tailcat 或现有 RokBot 连接转发。请确认电脑端 RokBot Desktop 与 Antigravity 桌面端已打开。</p>
    ${safeErr ? `<p style="font-size:12px;opacity:.75">${safeErr}</p>` : ''}
    <button onclick="location.reload()">重新检测</button>
  </div>
</body>
</html>`;
}

function stripTicketFromPath(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  const basePath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  let stripped = basePath;
  if (stripped === AGY_REMOTE_MOUNT_PREFIX) {
    stripped = '/';
  } else if (stripped.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
    stripped = stripped.slice(AGY_REMOTE_MOUNT_PREFIX.length);
  }
  if (!stripped.startsWith('/')) stripped = `/${stripped}`;
  if (qIdx < 0) return stripped;
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  params.delete('ticket');
  params.delete('machine');
  const qs = params.toString();
  return qs ? `${stripped}?${qs}` : stripped;
}

function getMachineCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)rokbot_agy_machine=([^;\s]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function readReqBodyBuffer(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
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
        req.destroy(new Error('Request body too large'));
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function rewriteHeaderUrl(raw: string | undefined, upstreamUrl: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const up = new URL(upstreamUrl);
    let p = parsed.pathname;
    if (p.startsWith(AGY_REMOTE_MOUNT_PREFIX)) {
      p = p.slice(AGY_REMOTE_MOUNT_PREFIX.length) || '/';
    }
    return `${up.protocol}//${up.host}${p}${parsed.search}`;
  } catch {
    return upstreamUrl;
  }
}

export interface AgyRemoteHttpDeps {
  db: HostDatabase;
  engine: RemotePluginHost;
  bus: EventBus;
  runtime?: AgyRuntimeContext;
}

function checkAgyAuth(
  req: IncomingMessage,
  url: URL,
  auth: AuthContext | null,
  deps: AgyRemoteHttpDeps,
): { ok: true; userId: string; userRole: 'admin' | 'member'; setCookieValue?: string } | { ok: false } {
  if (auth) {
    const existingSess = verifyAgySessionCookie(deps.db, req.headers.cookie);
    return {
      ok: true,
      userId: auth.user.id,
      userRole: auth.user.role,
      setCookieValue:
        existingSess && existingSess.userId === auth.user.id
          ? undefined
          : signSessionCookieValue(deps.db, auth.user.id),
    };
  }
  const ticket = url.searchParams.get('ticket');
  if (ticket) {
    const verified = deps.engine.verifyUiTicketDetails(AGY_REMOTE_PLUGIN_ID, ticket);
    if (verified) {
      const user = deps.db.getUserById(verified.userId);
      if (!user) return { ok: false };
      return {
        ok: true,
        userId: verified.userId,
        userRole: user.role,
        setCookieValue: signSessionCookieValue(deps.db, verified.userId),
      };
    }
  }
  const sess = verifyAgySessionCookie(deps.db, req.headers.cookie);
  if (sess) {
    const user = deps.db.getUserById(sess.userId);
    if (!user) return { ok: false };
    return { ok: true, userId: sess.userId, userRole: user.role };
  }
  return { ok: false };
}

export async function handleAgyRemoteHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext | null,
  deps: AgyRemoteHttpDeps,
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== AGY_REMOTE_MOUNT_PREFIX && !pathname.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
    return false;
  }

  // Strip global X-Frame-Options: SAMEORIGIN so cross-origin iframes (desktop/web) can mount agy-remote,
  // including 401/403/502 error responses.
  res.removeHeader('X-Frame-Options');

  const plugin = deps.engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
  if (!plugin || !plugin.enabled) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'agy-remote plugin is not enabled' }));
    return true;
  }

  const authCheck = checkAgyAuth(req, url, auth, deps);
  if (!authCheck.ok) {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    if (wantsHtml) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:40px;text-align:center"><h2>需要登录 RokBot</h2><p>请从 RokBot 插件市场或快捷入口打开反重力远程。</p></body>');
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'authentication required for agy-remote' }));
    }
    return true;
  }

  const cookiesToSet: string[] = [];
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  if (authCheck.setCookieValue) {
    cookiesToSet.push(
      `${AGY_REMOTE_SESSION_COOKIE}=${encodeURIComponent(authCheck.setCookieValue)}; Path=${AGY_REMOTE_MOUNT_PREFIX}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureAttr}`,
    );
  }
  const queryMachine = url.searchParams.get('machine')?.trim() || null;
  if (queryMachine) {
    cookiesToSet.push(
      `${AGY_REMOTE_MACHINE_COOKIE}=${encodeURIComponent(queryMachine)}; Path=${AGY_REMOTE_MOUNT_PREFIX}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureAttr}`,
    );
  }
  const refererMachine = getMachineFromReferer(req.headers.referer);
  const preferredMachineId = queryMachine ?? refererMachine ?? getMachineCookie(req.headers.cookie);

  if (pathname === AGY_REMOTE_MOUNT_PREFIX) {
    const headers: Record<string, string | string[]> = {
      Location: `${AGY_REMOTE_MOUNT_PREFIX}/${url.search}`,
      'Cache-Control': 'no-store',
    };
    if (cookiesToSet.length > 0) headers['Set-Cookie'] = cookiesToSet;
    res.writeHead(302, headers);
    res.end();
    return true;
  }

  const target = await resolveAgyTarget(plugin.config, deps.runtime, authCheck.userId, preferredMachineId, {
    allowMachineFallback: !queryMachine,
    userRole: authCheck.userRole,
  });
  const reqSubPath = stripTicketFromPath(req.url || `${pathname}${url.search}`);
  if (
    target &&
    authCheck.userRole !== 'admin' &&
    (target.transport === 'local-hub' || target.transport === 'legacy-proxy') &&
    (reqSubPath.startsWith('/__agy_lan/') ||
      reqSubPath.startsWith('/__lan/') ||
      reqSubPath.startsWith('/__agy_brain/') ||
      reqSubPath.startsWith('/__agy_caffeinate'))
  ) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'admin permission required for host-local proxy endpoint' }));
    return true;
  }
  if (!target) {
    const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
    const headers: Record<string, string | string[]> = { 'Cache-Control': 'no-store' };
    if (cookiesToSet.length > 0) headers['Set-Cookie'] = cookiesToSet;
    if (wantsHtml) {
      headers['Content-Type'] = 'text/html; charset=utf-8';
      res.writeHead(502, headers);
      res.end(renderAgyOfflineHtml());
    } else {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      res.writeHead(502, headers);
      res.end(JSON.stringify({ ok: false, error: 'agy-remote upstream unreachable' }));
    }
    return true;
  }

  const defaultLang = plugin.config.defaultLang === 'en' ? 'en' : 'zh';
  const effectiveMachineId = target.machineId ?? preferredMachineId ?? null;
  const upstreamPath = stripTicketFromPath(req.url || `${pathname}${url.search}`);
  const isLikelyRewrite =
    req.method === 'GET' &&
    (upstreamPath === '/' ||
      upstreamPath.startsWith('/c/') ||
      upstreamPath.startsWith('/__lan/') ||
      upstreamPath.startsWith('/__agy_manifest.webmanifest') ||
      String(req.headers.accept ?? '').includes('text/html'));

  const isStreamingContentType = (ct: string): boolean =>
    ct.includes('text/event-stream') ||
    ct.includes('application/connect+') ||
    ct.includes('application/grpc') ||
    ct.includes('application/x-ndjson');

  if (target.kind === 'tunnel') {
    if (!deps.runtime) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'agy-remote tunnel runtime unavailable' }));
      return true;
    }
    const fwdHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
    if (isLikelyRewrite) fwdHeaders['accept-encoding'] = 'identity';
    delete fwdHeaders['authorization'];
    delete fwdHeaders['x-forwarded-host'];
    delete fwdHeaders['x-forwarded-proto'];
    delete fwdHeaders['connection'];
    delete fwdHeaders['keep-alive'];
    delete fwdHeaders['transfer-encoding'];
    delete fwdHeaders['upgrade'];
    delete fwdHeaders['proxy-connection'];
    const reqBody = await readReqBodyBuffer(req);
    if (reqBody.length > 0) {
      fwdHeaders['content-length'] = String(reqBody.length);
    } else {
      delete fwdHeaders['content-length'];
    }
    const sanitizeTunnelHeaders = (hdrs: Record<string, string | string[]>) => {
      const outHeaders: Record<string, string | string[]> = { ...hdrs };
      delete outHeaders['content-security-policy'];
      delete outHeaders['content-security-policy-report-only'];
      delete outHeaders['x-frame-options'];
      delete outHeaders['strict-transport-security'];
      // Strip hop-by-hop headers so streaming works cleanly across HTTP/1.1 Tailcat and HTTP/2 Caddy.
      delete outHeaders['connection'];
      delete outHeaders['keep-alive'];
      delete outHeaders['transfer-encoding'];
      delete outHeaders['upgrade'];
      if (typeof outHeaders.location === 'string') {
        const loc = outHeaders.location;
        if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
          outHeaders.location = `${AGY_REMOTE_MOUNT_PREFIX}${loc}`;
        }
      }
      if (cookiesToSet.length > 0) {
        const prev = outHeaders['set-cookie'];
        const prevArr = Array.isArray(prev) ? prev : prev ? [prev] : [];
        outHeaders['set-cookie'] = [...prevArr, ...cookiesToSet];
      }
      return outHeaders;
    };
    const isRewritableResponse = (hdrs: Record<string, string | string[]>) => {
      const ct = String(hdrs['content-type'] ?? '').toLowerCase();
      const isHtml = ct.includes('text/html') && !hdrs['content-encoding'];
      const isManifest = upstreamPath.split('?')[0] === '/__agy_manifest.webmanifest' && !hdrs['content-encoding'];
      return { isHtml, isManifest };
    };
    const wantsFriendlyOffline = (status: number, hdrs: Record<string, string | string[]>) => {
      const ct = String(hdrs['content-type'] ?? '').toLowerCase();
      return (
        (status === 502 || status === 503) &&
        !ct.includes('text/html') &&
        String(req.headers.accept ?? '').includes('text/html')
      );
    };
    try {
      await deps.runtime.tunnelHub.proxyHttp(target.session, {
        method: req.method || 'GET',
        path: upstreamPath,
        headers: fwdHeaders,
        body: reqBody,
        streamTo: res,
        shouldStream: (status, hdrs) => {
          if (wantsFriendlyOffline(status, hdrs)) return false;
          const { isHtml, isManifest } = isRewritableResponse(hdrs);
          return !isHtml && !isManifest;
        },
        sanitizeStreamHeaders: (_status, hdrs) => {
          const outHeaders = sanitizeTunnelHeaders(hdrs);
          const ct = String(hdrs['content-type'] ?? '').toLowerCase();
          if (isStreamingContentType(ct)) {
            outHeaders['cache-control'] = 'no-cache, no-transform';
            outHeaders['x-accel-buffering'] = 'no';
            delete outHeaders['content-length'];
            res.setTimeout?.(0);
          }
          return outHeaders;
        },
        rewriteResponse: (status, hdrs, rawBody) => {
          const outHeaders = sanitizeTunnelHeaders(hdrs);
          if (wantsFriendlyOffline(status, hdrs)) {
            const errText = rawBody.toString('utf8').trim();
            const buf = Buffer.from(
              renderAgyOfflineHtml(errText || '目标电脑上的 Antigravity 桌面端端口未响应'),
              'utf8',
            );
            outHeaders['content-type'] = 'text/html; charset=utf-8';
            outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['content-encoding'];
            return { headers: outHeaders, body: buf };
          }
          const { isHtml, isManifest } = isRewritableResponse(hdrs);
          if (isHtml || isManifest) {
            const text = rawBody.toString('utf8');
            const next = isHtml
              ? rewriteAgyHtml(text, AGY_REMOTE_MOUNT_PREFIX, defaultLang, effectiveMachineId)
              : rewriteManifestJson(text, AGY_REMOTE_MOUNT_PREFIX, effectiveMachineId);
            const buf = Buffer.from(next, 'utf8');
            if (isHtml) outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-encoding'];
            void status;
            return { headers: outHeaders, body: buf };
          }
          outHeaders['content-length'] = String(rawBody.length);
          delete outHeaders['transfer-encoding'];
          return { headers: outHeaders, body: rawBody };
        },
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderAgyOfflineHtml(err instanceof Error ? err.message : String(err)));
      } else {
        res.end();
      }
    }
    return true;
  }

  const upstreamUrl = target.url;
  const setCookieHeader = cookiesToSet.length > 0 ? cookiesToSet : undefined;
  const up = new URL(upstreamUrl);
  const forwardHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
  forwardHeaders.host = up.host;
  if (typeof req.headers.origin === 'string') {
    forwardHeaders.origin = rewriteHeaderUrl(req.headers.origin, upstreamUrl);
  }
  if (typeof req.headers.referer === 'string') {
    forwardHeaders.referer = rewriteHeaderUrl(req.headers.referer, upstreamUrl);
  }
  if (isLikelyRewrite) {
    forwardHeaders['accept-encoding'] = 'identity';
  }
  delete forwardHeaders['authorization'];
  delete forwardHeaders['x-forwarded-host'];
  delete forwardHeaders['x-forwarded-proto'];

  const mod = up.protocol === 'https:' ? https : http;

  await new Promise<void>((resolve) => {
    const proxyReq = mod.request(
      {
        hostname: up.hostname,
        port: up.port || (up.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: upstreamPath,
        headers: forwardHeaders,
      },
      (proxyRes) => {
        const ct = String(proxyRes.headers['content-type'] ?? '').toLowerCase();
        const outHeaders: Record<string, string | string[] | undefined> = { ...proxyRes.headers };
        delete outHeaders['content-security-policy'];
        delete outHeaders['content-security-policy-report-only'];
        delete outHeaders['x-frame-options'];
        delete outHeaders['strict-transport-security'];

        if (typeof outHeaders.location === 'string') {
          const loc = outHeaders.location;
          if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith(`${AGY_REMOTE_MOUNT_PREFIX}/`)) {
            outHeaders.location = `${AGY_REMOTE_MOUNT_PREFIX}${loc}`;
          }
        }
        if (setCookieHeader) {
          const prev = outHeaders['set-cookie'];
          const prevArr = Array.isArray(prev) ? prev : prev ? [prev] : [];
          outHeaders['set-cookie'] = [...prevArr, ...setCookieHeader];
        }

        const isHtml = ct.includes('text/html') && !proxyRes.headers['content-encoding'];
        const isManifest =
          upstreamPath.split('?')[0] === '/__agy_manifest.webmanifest' &&
          !proxyRes.headers['content-encoding'];

        if (
          (proxyRes.statusCode === 502 || proxyRes.statusCode === 503) &&
          !ct.includes('text/html') &&
          String(req.headers.accept ?? '').includes('text/html')
        ) {
          const errChunks: Buffer[] = [];
          let errLen = 0;
          proxyRes.on('data', (c: Buffer) => {
            if (errLen < 4096) {
              const slice = c.subarray(0, 4096 - errLen);
              errChunks.push(slice);
              errLen += slice.length;
            }
          });
          proxyRes.on('end', () => {
            const errText = Buffer.concat(errChunks).toString('utf8').trim();
            const offlineHeaders: http.OutgoingHttpHeaders = {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            };
            if (setCookieHeader) offlineHeaders['Set-Cookie'] = setCookieHeader;
            if (!res.headersSent) {
              res.writeHead(502, offlineHeaders);
            }
            res.end(renderAgyOfflineHtml(errText || '目标电脑上的 Antigravity 桌面端端口未响应'));
            resolve();
          });
          proxyRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
            resolve();
          });
          return;
        }

        if (isHtml || isManifest) {
          const chunks: Buffer[] = [];
          proxyRes.on('data', (c: Buffer) => chunks.push(c));
          proxyRes.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            const rewritten = isHtml
              ? rewriteAgyHtml(rawText, AGY_REMOTE_MOUNT_PREFIX, defaultLang, effectiveMachineId)
              : rewriteManifestJson(rawText, AGY_REMOTE_MOUNT_PREFIX, effectiveMachineId);
            const buf = Buffer.from(rewritten, 'utf8');
            if (isHtml) outHeaders['cache-control'] = 'no-store';
            outHeaders['content-length'] = String(buf.length);
            delete outHeaders['transfer-encoding'];
            delete outHeaders['content-encoding'];
            if (!res.headersSent) {
              res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
            }
            res.end(buf);
            resolve();
          });
          proxyRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
            resolve();
          });
          return;
        }

        const isStream = isStreamingContentType(ct);
        if (isStream) {
          outHeaders['cache-control'] = 'no-cache, no-transform';
          outHeaders['x-accel-buffering'] = 'no';
          res.setTimeout?.(0);
        }
        delete outHeaders['content-length'];
        if (proxyRes.headers['content-length'] && !isStream) {
          outHeaders['content-length'] = proxyRes.headers['content-length'];
        }
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode ?? 200, outHeaders as http.OutgoingHttpHeaders);
          if (isStream) res.flushHeaders?.();
        }
        proxyRes.pipe(res);
        proxyRes.on('end', resolve);
        proxyRes.on('close', resolve);
        res.on('close', () => {
          proxyReq.destroy();
          resolve();
        });
      },
    );

    proxyReq.on('error', (err) => {
      invalidateAgyUpstreamCache();
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderAgyOfflineHtml(err.message));
      } else {
        res.end();
      }
      resolve();
    });

    req.pipe(proxyReq);
  });

  return true;
}

export async function handleAgyRemoteUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  deps: AgyRemoteHttpDeps & { authenticate?: (req: IncomingMessage) => AuthContext | null },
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
  const authCtx = deps.authenticate ? deps.authenticate(req) : null;
  const authCheck = checkAgyAuth(req, url, authCtx, deps);
  if (!authCheck.ok) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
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

  const onConnect = () => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = up.host;
    if (typeof req.headers.origin === 'string') {
      headers.origin = rewriteHeaderUrl(req.headers.origin, upstreamUrl);
    }
    if (typeof req.headers.referer === 'string') {
      headers.referer = rewriteHeaderUrl(req.headers.referer, upstreamUrl);
    }
    delete headers['authorization'];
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
    backend.write(raw);
    if (head && head.length > 0) backend.write(head);
    backend.pipe(socket);
    socket.pipe(backend);
  };
  const backend = useTls
    ? tls.connect({ host: up.hostname, port, servername: up.hostname }, onConnect)
    : net.connect(port, up.hostname, onConnect);
  backend.on('error', () => {
    invalidateAgyUpstreamCache();
    socket.destroy();
  });
  socket.on('error', () => backend.destroy());
  backend.on('close', () => {
    if (!socket.destroyed) socket.end();
  });
  socket.on('close', () => {
    if (!backend.destroyed) backend.end();
  });
  return true;
}

type AgyBridgeTarget =
  | { kind: 'http'; key: string; url: string; ownerUserId?: string; machineId?: string }
  | { kind: 'tunnel'; key: string; session: AgyTunnelSession; ownerUserId: string; machineId: string };

function extractTrajectoryWorkspace(trajInfo: Record<string, unknown> | undefined): string {
  if (!trajInfo || typeof trajInfo !== 'object') return '';
  const workspaces = Array.isArray(trajInfo.workspaces)
    ? (trajInfo.workspaces as Array<Record<string, unknown>>)
    : [];
  const raw = workspaces[0]?.workspaceFolderAbsoluteUri;
  if (typeof raw !== 'string' || !raw.trim()) return '';
  if (raw.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(raw).pathname);
    } catch {
      return raw.slice('file://'.length);
    }
  }
  return raw;
}

/**
 * Optional SSE & trajectory polling bridge forwarding `task_done` / `waiting_for_user`
 * events from local/remote agy-remote targets (HTTP or WS tunnel) into RokBot's
 * notifications feed & PluginTriggerEngine.
 */
export class AgyRemoteEventBridge {
  private stopped = true;
  private req: http.ClientRequest | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollPromise: Promise<void> | null = null;
  private readonly pollIntervalMs: number;
  private readonly initializedTargets = new Set<string>();
  private readonly trajStates = new Map<string, { status: string; runningSince: number; title: string }>();
  private readonly tunnelSseControllers = new Map<string, AbortController>();
  private readonly projectsCache = new Map<string, { ts: number; projects: AgyProjectInfo[] }>();
  private readonly convMetaCache = new Map<
    string,
    { ts: number; projectId?: string; projectName?: string; title?: string; workspace?: string }
  >();
  private readonly warnLastAt = new Map<string, number>();
  private readonly pollBackoffUntil = new Map<string, number>();
  private readonly recentDispatchedEvents = new Map<string, number>();
  private backoffMs = 3_000;

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly engine: RemotePluginHost,
    private readonly runtime?: AgyRuntimeContext,
    private readonly triggers?: PluginTriggerEngine,
    opts?: { pollIntervalMs?: number },
  ) {
    this.pollIntervalMs = Math.max(100, opts?.pollIntervalMs ?? 5_000);
    if (this.runtime) {
      this.runtime.tunnelHub.setTaskDoneHandler((userId, machineId, info) => {
        const session = this.runtime?.tunnelHub.getSession(userId, machineId) ?? null;
        const target: AgyBridgeTarget | null = session
          ? {
              kind: 'tunnel',
              key: `tunnel:${userId}:${machineId}`,
              session,
              ownerUserId: userId,
              machineId,
            }
          : null;
        void this.dispatchEvent(target, 'task_done', { ...info }, { ownerUserId: userId, machineId, broadcast: true });
      });
      this.runtime.tunnelHub.setSessionConnectHandler((session) => {
        if (this.stopped) return;
        const plugin = this.engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
        if (!plugin || !plugin.enabled || plugin.config.forwardNotificationsToRokBot === false) return;
        const configuredRaw = typeof plugin.config.upstreamUrl === 'string' ? plugin.config.upstreamUrl.trim() : '';
        if (configuredRaw && configuredRaw.toLowerCase() !== 'auto') return;
        this.ensureTunnelSse({
          kind: 'tunnel',
          key: `tunnel:${session.info.userId}:${session.info.machineId}`,
          session,
          ownerUserId: session.info.userId,
          machineId: session.info.machineId,
        });
      });
    }
  }

  private warnThrottled(key: string, message: string, err?: unknown, intervalMs = 60_000): void {
    const now = Date.now();
    const prev = this.warnLastAt.get(key) ?? 0;
    if (now - prev < intervalMs) return;
    this.warnLastAt.set(key, now);
    const detail = err ? `: ${err instanceof Error ? err.message : String(err)}` : '';
    console.warn(`[agy-remote] ${message}${detail}`);
  }

  private createRpcCaller(target: AgyBridgeTarget): AgyConnectRpcFn {
    if (target.kind === 'http') {
      return createHttpConnectRpc(target.url);
    }
    const tunnelHub = this.runtime?.tunnelHub;
    if (!tunnelHub) {
      return async () => {
        throw new Error('AGY tunnel runtime unavailable');
      };
    }
    return async (servicePath, payload = {}, timeoutMs = 8_000) => {
      const res = await tunnelHub.fetchJson(
        target.session,
        'POST',
        servicePath,
        payload,
        timeoutMs,
        { 'connect-protocol-version': '1' },
      );
      return assertConnectRpcResponse(servicePath, res.status, res.data);
    };
  }

  private async resolveBridgeTargets(config: Record<string, unknown>): Promise<AgyBridgeTarget[]> {
    const configuredRaw = typeof config.upstreamUrl === 'string' ? config.upstreamUrl.trim() : '';
    if (configuredRaw && configuredRaw.toLowerCase() !== 'auto') {
      const target = await resolveAgyTarget(config, this.runtime);
      if (target && target.kind === 'http') {
        return [{ kind: 'http', key: `http:${target.url}`, url: target.url, machineId: target.machineId }];
      }
      return [];
    }

    const targets: AgyBridgeTarget[] = [];
    if (this.runtime) {
      for (const session of this.runtime.tunnelHub.listSessions()) {
        targets.push({
          kind: 'tunnel',
          key: `tunnel:${session.info.userId}:${session.info.machineId}`,
          session,
          ownerUserId: session.info.userId,
          machineId: session.info.machineId,
        });
      }
      const localUrl = await this.runtime.getLocalProxyUrl().catch((err) => {
        this.warnThrottled('resolve:local-proxy', 'getLocalProxyUrl failed', err);
        return null;
      });
      if (localUrl) {
        targets.push({ kind: 'http', key: `http:${localUrl}`, url: localUrl, machineId: 'host-local' });
        return targets;
      }
    }

    const legacyUrl = await resolveAgyUpstreamUrl(config).catch((err) => {
      this.warnThrottled('resolve:legacy-url', 'resolveAgyUpstreamUrl failed', err);
      return null;
    });
    if (legacyUrl) {
      targets.push({ kind: 'http', key: `http:${legacyUrl}`, url: legacyUrl });
    }
    return targets;
  }

  private async enrichEventPayload(
    target: AgyBridgeTarget | null,
    rawInfo: Record<string, unknown>,
    trajInfo?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const conversationId = String(rawInfo.conversationId ?? rawInfo.id ?? '').trim();
    const trajMeta = (trajInfo?.metadata ?? {}) as Record<string, unknown>;
    const initialProjectId =
      (typeof rawInfo.projectId === 'string' ? rawInfo.projectId.trim() : '') ||
      (typeof trajInfo?.projectId === 'string' ? trajInfo.projectId.trim() : '') ||
      (typeof trajMeta.projectId === 'string' ? trajMeta.projectId.trim() : '');
    const initialProjectName =
      (typeof rawInfo.projectName === 'string' ? rawInfo.projectName.trim() : '') ||
      (typeof trajInfo?.projectName === 'string' ? trajInfo.projectName.trim() : '');
    const initialWorkspace =
      (typeof rawInfo.workspace === 'string' ? rawInfo.workspace.trim() : '') ||
      extractTrajectoryWorkspace(trajInfo);
    const initialTitle = String(rawInfo.title ?? trajInfo?.summary ?? '').trim().slice(0, 100);

    let projectId = initialProjectId;
    let projectName = initialProjectName;
    let title = initialTitle;
    let workspace = initialWorkspace;

    if (target && conversationId && (!projectId || !projectName)) {
      const cacheKey = `${target.key}::${conversationId}`;
      const now = Date.now();
      const cached = this.convMetaCache.get(cacheKey);
      if (cached && now - cached.ts < 60_000 && cached.projectId && cached.projectName) {
        projectId = projectId || cached.projectId;
        projectName = projectName || cached.projectName;
        title = title || cached.title || '';
        workspace = workspace || cached.workspace || '';
      } else {
        try {
          const cachedProjects = this.projectsCache.get(target.key);
          const projects = cachedProjects && now - cachedProjects.ts < 60_000 ? cachedProjects.projects : undefined;
          const resolved = await resolveAgyConversationProjectMeta(this.createRpcCaller(target), {
            conversationId,
            title,
            workspace,
            projectId,
            projectName,
            projects,
            mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
          });
          if (resolved.projects) {
            this.projectsCache.set(target.key, { ts: now, projects: resolved.projects });
          }
          projectId = resolved.projectId || projectId;
          projectName = resolved.projectName || projectName;
          title = resolved.title || title;
          workspace = resolved.workspace || workspace;
          if (projectId || projectName) {
            this.convMetaCache.set(cacheKey, {
              ts: now,
              ...(projectId ? { projectId } : {}),
              ...(projectName ? { projectName } : {}),
              ...(title ? { title } : {}),
              ...(workspace ? { workspace } : {}),
            });
          }
        } catch (err) {
          this.warnThrottled(
            `meta:${target.key}:${conversationId}`,
            `metadata enrichment failed for ${conversationId}`,
            err,
          );
        }
      }
    }

    return {
      ...rawInfo,
      ...(rawInfo.id !== undefined ? {} : conversationId ? { id: conversationId } : {}),
      conversationId,
      ...(title ? { title } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(workspace ? { workspace } : {}),
      ...(target?.machineId && rawInfo.machineId === undefined ? { machineId: target.machineId } : {}),
    };
  }

  private async dispatchEvent(
    target: AgyBridgeTarget | null,
    eventName: 'task_done' | 'waiting_for_user',
    rawInfo: Record<string, unknown>,
    opts: { ownerUserId?: string; machineId?: string; broadcast?: boolean; trajInfo?: Record<string, unknown> } = {},
  ): Promise<void> {
    const convKey = String(rawInfo.conversationId ?? rawInfo.id ?? '').trim();
    if (convKey) {
      const dedupeKey = `${target?.key ?? 'global'}:${eventName}:${convKey}`;
      const now = Date.now();
      const prevAt = this.recentDispatchedEvents.get(dedupeKey) ?? 0;
      if (now - prevAt < 5_000) {
        return;
      }
      this.recentDispatchedEvents.set(dedupeKey, now);
      if (this.recentDispatchedEvents.size > 256) {
        for (const [k, ts] of this.recentDispatchedEvents) {
          if (now - ts >= 10_000) this.recentDispatchedEvents.delete(k);
        }
      }
    }
    const enriched = await this.enrichEventPayload(target, rawInfo, opts.trajInfo);
    const machineId = opts.machineId ?? target?.machineId;
    if (opts.broadcast && eventName === 'task_done') {
      this.broadcastTaskDone(
        enriched as { id?: string; title?: string; elapsedSec?: number },
        machineId,
        opts.ownerUserId ?? target?.ownerUserId,
      );
    }
    const resolvedOwner =
      opts.ownerUserId ??
      target?.ownerUserId ??
      ((this.db.db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at_ms ASC LIMIT 1").get() as { id?: string } | undefined)?.id);
    await this.emitToTriggers(eventName, enriched, resolvedOwner);
  }

  private emitToTriggers(
    eventName: 'task_done' | 'waiting_for_user',
    info: Record<string, unknown>,
    ownerUserId?: string,
  ): Promise<unknown> | void {
    if (!this.triggers) return;
    return this.triggers
      .handleEvent({
        pluginId: AGY_REMOTE_PLUGIN_ID,
        event: eventName,
        ownerUserId,
        data: {
          ...info,
          conversationId: String(info.conversationId ?? info.id ?? ''),
        },
      })
      .then((res) => {
        if (res && res.ok === false) {
          console.warn(`[agy-remote] trigger handleEvent returned ok=false (${eventName}): ${res.reason ?? 'unknown'}`);
        }
        return res;
      })
      .catch((err) => {
        console.warn(
          `[agy-remote] emitToTriggers failed (${eventName}, conv=${String(info.conversationId ?? info.id ?? '')}):`,
          err instanceof Error ? err.message : String(err),
        );
      });
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
    this.pollTimer = setInterval(() => void this.pollTrajectories(), this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.req) {
      try {
        this.req.destroy();
      } catch {
        // ignore
      }
      this.req = null;
    }
    for (const ctrl of this.tunnelSseControllers.values()) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    this.tunnelSseControllers.clear();
    this.pollBackoffUntil.clear();
  }

  /** Run an immediate trajectory poll cycle (awaits any in-flight poll first). */
  async pollNow(): Promise<void> {
    this.pollBackoffUntil.clear();
    if (this.pollPromise) {
      await this.pollPromise.catch(() => undefined);
    }
    await this.pollTrajectories();
  }

  private async pollTrajectories(): Promise<void> {
    if (this.stopped || this.pollPromise || !this.triggers) return;
    const run = this.runPollCycle();
    this.pollPromise = run;
    try {
      await run;
    } finally {
      if (this.pollPromise === run) this.pollPromise = null;
    }
  }

  private async runPollCycle(): Promise<void> {
    const plugin = this.engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
    if (!plugin || !plugin.enabled) return;

    const targets = await this.resolveBridgeTargets(plugin.config);
    if (this.stopped) return;

    const activeKeys = new Set(targets.map((t) => t.key));
    for (const key of [...this.initializedTargets]) {
      if (!activeKeys.has(key)) {
        this.initializedTargets.delete(key);
        const prefix = `${key}::`;
        for (const sk of [...this.trajStates.keys()]) {
          if (sk.startsWith(prefix)) this.trajStates.delete(sk);
        }
      }
    }

    if (plugin.config.forwardNotificationsToRokBot !== false) {
      this.syncTunnelSseConnections(targets);
    } else {
      for (const ctrl of this.tunnelSseControllers.values()) ctrl.abort();
      this.tunnelSseControllers.clear();
    }

    if (plugin.config.pollWaitingTasks === false || targets.length === 0) return;

    await Promise.allSettled(targets.map((target) => this.pollTargetTrajectories(target)));
  }

  private async pollTargetTrajectories(target: AgyBridgeTarget): Promise<void> {
    if (this.stopped) return;
    if (
      target.kind === 'tunnel' &&
      (!target.session.info.hubOnline || target.session.ws.readyState !== target.session.ws.OPEN)
    ) {
      return;
    }
    const backoffUntil = this.pollBackoffUntil.get(target.key) ?? 0;
    if (backoffUntil > Date.now()) return;
    try {
      const trajMap = await getAllCascadeTrajectoriesWithRpc(this.createRpcCaller(target), 4_000);
      this.pollBackoffUntil.delete(target.key);
      const now = Date.now();
      const targetInitialized = this.initializedTargets.has(target.key);
      for (const [id, info] of Object.entries(trajMap)) {
        if (!id || !info || typeof info !== 'object') continue;
        const status = String(info.status ?? 'CASCADE_RUN_STATUS_IDLE');
        const title = String(info.summary ?? '').trim().slice(0, 100);
        const stateKey = `${target.key}::${id}`;
        const prev = this.trajStates.get(stateKey);
        if (!prev) {
          this.trajStates.set(stateKey, {
            status,
            runningSince: status === 'CASCADE_RUN_STATUS_RUNNING' ? now : 0,
            title,
          });
          continue;
        }
        if (targetInitialized) {
          if (status === 'CASCADE_RUN_STATUS_WAITING_FOR_USER' && prev.status !== 'CASCADE_RUN_STATUS_WAITING_FOR_USER') {
            await this.dispatchEvent(
              target,
              'waiting_for_user',
              { id, conversationId: id, title: title || prev.title },
              { trajInfo: info },
            );
          } else if (prev.status === 'CASCADE_RUN_STATUS_RUNNING' && status === 'CASCADE_RUN_STATUS_IDLE') {
            const elapsedSec = prev.runningSince ? Math.round((now - prev.runningSince) / 1000) : undefined;
            await this.dispatchEvent(
              target,
              'task_done',
              { id, conversationId: id, title: title || prev.title, elapsedSec },
              { trajInfo: info },
            );
          }
        }
        this.trajStates.set(stateKey, {
          status,
          runningSince:
            status === 'CASCADE_RUN_STATUS_RUNNING'
              ? prev.status === 'CASCADE_RUN_STATUS_RUNNING'
                ? prev.runningSince
                : now
              : 0,
          title: title || prev.title,
        });
      }
      this.initializedTargets.add(target.key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        target.kind === 'tunnel' &&
        (!target.session.info.hubOnline ||
          target.session.ws.readyState !== target.session.ws.OPEN ||
          /desktop hub is offline|tunnel disconnected|tunnel closed|offline|503/i.test(msg))
      ) {
        return;
      }
      const isUnreachable = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed/i.test(msg);
      if (isUnreachable) {
        this.pollBackoffUntil.set(target.key, Date.now() + 30_000);
        this.warnThrottled(`poll:${target.key}`, `pollTrajectories failed (${target.key})`, err, 15 * 60_000);
        return;
      }
      this.warnThrottled(`poll:${target.key}`, `pollTrajectories failed (${target.key})`, err, 5 * 60_000);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.retryTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, Math.round(this.backoffMs * 1.6));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  private createSseChunkHandler(target: AgyBridgeTarget): (chunk: string | Buffer) => void {
    let buf = '';
    let eventName = '';
    return (chunk: string | Buffer) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line) {
          eventName = '';
          continue;
        }
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:') && (eventName === 'task_done' || eventName === 'waiting_for_user')) {
          try {
            const parsed = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
            void this.dispatchEvent(target, eventName, parsed, { broadcast: true });
          } catch (err) {
            console.warn(
              `[agy-remote] malformed SSE JSON (${target.key}, event=${eventName}):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }
    };
  }

  private syncTunnelSseConnections(targets: AgyBridgeTarget[]): void {
    const activeTunnelKeys = new Set<string>();
    for (const t of targets) {
      if (t.kind === 'tunnel') {
        activeTunnelKeys.add(t.key);
        this.ensureTunnelSse(t);
      }
    }
    for (const [key, ctrl] of [...this.tunnelSseControllers.entries()]) {
      if (!activeTunnelKeys.has(key)) {
        this.tunnelSseControllers.delete(key);
        ctrl.abort();
      }
    }
  }

  private ensureTunnelSse(target: Extract<AgyBridgeTarget, { kind: 'tunnel' }>): void {
    if (this.stopped || !this.runtime) return;
    if (this.tunnelSseControllers.has(target.key)) return;
    if (target.session.ws.readyState !== target.session.ws.OPEN || !target.session.info.hubOnline) return;

    const ctrl = new AbortController();
    this.tunnelSseControllers.set(target.key, ctrl);
    const onChunkText = this.createSseChunkHandler(target);
    let streamStatus = 200;

    void this.runtime.tunnelHub
      .proxyHttp(target.session, {
        method: 'GET',
        path: '/__agy_events',
        headers: { accept: 'text/event-stream' },
        signal: ctrl.signal,
        onResponse: (status) => {
          streamStatus = status;
        },
        onChunk: (chunk) => {
          if (streamStatus === 200) onChunkText(chunk);
        },
      })
      .then(() => {
        if (streamStatus !== 200 && !ctrl.signal.aborted) {
          if (streamStatus === 503 && !target.session.info.hubOnline) {
            return;
          }
          this.warnThrottled(
            `sse:${target.key}`,
            `tunnel SSE /__agy_events returned HTTP ${streamStatus} (${target.key})`,
            undefined,
            15 * 60_000,
          );
        }
      })
      .catch((err) => {
        if (ctrl.signal.aborted || this.stopped) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (
          target.session.ws.readyState !== target.session.ws.OPEN ||
          !target.session.info.hubOnline ||
          /tunnel disconnected|tunnel closed|desktop hub is offline|aborted/i.test(msg)
        ) {
          return;
        }
        this.warnThrottled(`sse:${target.key}`, `tunnel SSE /__agy_events error (${target.key})`, err, 15 * 60_000);
      })
      .finally(() => {
        if (this.tunnelSseControllers.get(target.key) === ctrl) {
          this.tunnelSseControllers.delete(target.key);
        }
      });
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const plugin = this.engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
    if (!plugin || !plugin.enabled || plugin.config.forwardNotificationsToRokBot === false) {
      this.scheduleReconnect();
      return;
    }
    const targets = await this.resolveBridgeTargets(plugin.config);
    if (this.stopped) return;

    this.syncTunnelSseConnections(targets);

    const httpTarget = targets.find((t): t is Extract<AgyBridgeTarget, { kind: 'http' }> => t.kind === 'http');
    if (!httpTarget) {
      this.scheduleReconnect();
      return;
    }

    const u = new URL('/__agy_events', httpTarget.url);
    const mod = u.protocol === 'https:' ? https : http;
    const onChunkText = this.createSseChunkHandler(httpTarget);
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname,
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          this.warnThrottled(`sse:${httpTarget.key}`, `SSE /__agy_events returned HTTP ${res.statusCode ?? 0}`);
          res.resume();
          this.scheduleReconnect();
          return;
        }
        this.backoffMs = 3_000;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => onChunkText(chunk));
        res.on('end', () => this.scheduleReconnect());
        res.on('close', () => this.scheduleReconnect());
      },
    );
    req.on('error', (err) => {
      this.warnThrottled(`sse:${httpTarget.key}`, `SSE /__agy_events request error (${httpTarget.key})`, err);
      this.scheduleReconnect();
    });
    req.end();
    this.req = req;
  }

  private broadcastTaskDone(
    info: { id?: string; title?: string; elapsedSec?: number },
    machineId?: string,
    ownerUserId?: string,
  ): void {
    const title = '反重力 · 任务完成';
    const body = info.title ? `${info.title}${info.elapsedSec ? ` (${info.elapsedSec}s)` : ''}` : 'Antigravity 对话任务已完成';
    const qs = new URLSearchParams();
    if (info.id) qs.set('c', info.id);
    if (machineId) qs.set('machine', machineId);
    const deepLink = `rokbot://plugins/agy-remote${qs.toString() ? `?${qs.toString()}` : ''}`;
    const now = Date.now();
    // Scope notifications strictly to tunnel owner, or admins only for host-local targets
    const users = ownerUserId
      ? ([{ id: ownerUserId }] as Array<{ id: string }>)
      : (this.db.db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as Array<{ id: string }>);
    for (const u of users) {
      const id = `agy-done-${crypto.randomUUID()}`;
      try {
        this.db.db
          .prepare(
            `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, read, created_at_ms)
             VALUES (?, ?, ?, 'plugin', ?, ?, ?, 0, ?)`,
          )
          .run(id, u.id, 'agy-remote', title, body, deepLink, now);
      } catch {
        // tolerate schema variations in older DBs
      }
      try {
        this.db.db
          .prepare(
            `INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms)
             VALUES (?, ?, 'agy-remote', 'plugin-task', ?, ?, 'unread', ?, ?, ?)`,
          )
          .run(
            `act-${id}`,
            u.id,
            title,
            body,
            JSON.stringify({ pluginId: 'agy-remote', conversationId: info.id, machineId, deepLink }),
            now,
            now,
          );
      } catch {
        // tolerate schema variations if activity_inbox table is absent
      }
      this.bus.publishNotification(u.id, {
        id,
        type: 'plugin',
        agentId: 'agy-remote',
        title,
        body,
        deepLink,
        createdAt: new Date(now).toISOString(),
        read: false,
      });
    }
  }
}
