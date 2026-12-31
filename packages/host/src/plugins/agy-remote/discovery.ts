import { AgyEmbeddedProxy, discoverAntigravityHub } from '../agy-embedded-proxy.js';
import { isAllowedUpstreamUrl } from '../agy-remote-client.js';
import {
  AgyTailcatForwarder,
  AgyTunnelHub,
  isTailcatLink,
  type AgyTailcatRelayConfig,
  type AgyTunnelMachineInfo,
  type AgyTunnelSession,
} from '../agy-tunnel.js';
import { httpGetJson, PROBE_TIMEOUT_MS } from './upstream-http.js';

const DEFAULT_CANDIDATES = ['http://127.0.0.1:55999', 'http://host.docker.internal:55999'];
const HEALTH_CACHE_TTL_MS = 10_000;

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

interface CachedUpstreamEntry {
  key: string;
  url: string;
  exp: number;
  epoch: number;
}

let globalCacheEpoch = 0;
let unscopedCachedUpstream: CachedUpstreamEntry | null = null;
const scopedCachedUpstreams = new WeakMap<object, CachedUpstreamEntry>();

export function invalidateAgyUpstreamCache(scope?: object): void {
  if (scope) {
    scopedCachedUpstreams.delete(scope);
    return;
  }
  unscopedCachedUpstream = null;
  globalCacheEpoch += 1;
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
  opts?: { allowMachineFallback?: boolean; preferDirectHttp?: boolean; userRole?: 'admin' | 'member'; cacheScope?: object },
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
  const legacyUrl = await resolveAgyUpstreamUrl(config, opts?.cacheScope ?? runtime);
  return legacyUrl ? { kind: 'http', url: legacyUrl, transport: 'legacy-proxy' } : null;
}

export async function resolveAgyUpstreamUrl(
  config: Record<string, unknown>,
  scope?: object,
): Promise<string | null> {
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
  const now = Date.now();
  const cached = scope ? scopedCachedUpstreams.get(scope) ?? null : unscopedCachedUpstream;
  if (cached && cached.key === cacheKey && cached.epoch === globalCacheEpoch && cached.exp > now) {
    return cached.url;
  }

  for (const candidate of DEFAULT_CANDIDATES) {
    try {
      const res = await httpGetJson(candidate, '/__agy_health', PROBE_TIMEOUT_MS);
      if (res.status >= 200 && res.status < 300 && res.data.ok === true) {
        const entry: CachedUpstreamEntry = {
          key: cacheKey,
          url: candidate,
          exp: Date.now() + HEALTH_CACHE_TTL_MS,
          epoch: globalCacheEpoch,
        };
        if (scope) {
          scopedCachedUpstreams.set(scope, entry);
        } else {
          unscopedCachedUpstream = entry;
        }
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}
