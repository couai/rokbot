import { getAgyEnrichedStatus, type AgyCompactTask } from '../agy-remote-client.js';
import { AGY_REMOTE_MOUNT_PREFIX } from './constants.js';
import {
  invalidateAgyUpstreamCache,
  listAgyMachines,
  resolveAgyTarget,
  type AgyDiscoveredMachine,
  type AgyRuntimeContext,
  type AgyTransportKind,
} from './discovery.js';
import { httpGetJson, httpPostJson } from './upstream-http.js';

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
