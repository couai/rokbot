import { listAgyConversations, type AgyConversationSummary } from './conversations.js';
import { httpGetJson } from './transport.js';
import { DEFAULT_AGY_MOUNT_PREFIX } from './upstream.js';

export interface AgyHealthRaw {
  online: true;
  upstreamUrl: string;
  hubOnline: boolean;
  hubPid: number | null;
  runningCount: number;
  caffeinate: { enabled: boolean; pid: number | null; since: number | null };
  version: string | null;
}

export interface AgyCompactTask {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  workspace: string | null;
  stepCount: number | null;
  updateTime: string;
  waitingForUser: boolean;
  isRunning: boolean;
  url: string;
}

export interface AgyEnrichedHealth extends AgyHealthRaw {
  waitingCount?: number;
  runningTasks: AgyCompactTask[];
  waitingTasks: AgyCompactTask[];
  recentTasks: AgyCompactTask[];
  enrichmentWarning?: string;
}

export async function fetchAgyHealthRaw(baseUrl: string, timeoutMs = 2_500): Promise<AgyHealthRaw> {
  const res = await httpGetJson(baseUrl, '/__agy_health', timeoutMs);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  const caff = (res.data?.caffeinate ?? {}) as Record<string, unknown>;
  return {
    online: true,
    upstreamUrl: baseUrl,
    hubOnline: Boolean(res.data?.hubOnline),
    hubPid: typeof res.data?.hubPid === 'number' ? res.data.hubPid : null,
    runningCount: typeof res.data?.runningCount === 'number' ? res.data.runningCount : 0,
    caffeinate: {
      enabled: Boolean(caff.enabled),
      pid: typeof caff.pid === 'number' ? caff.pid : null,
      since: typeof caff.since === 'number' ? caff.since : null,
    },
    version: typeof res.data?.version === 'string' ? res.data.version : null,
  };
}

function compactTask(item: AgyConversationSummary): AgyCompactTask {
  return {
    id: item.id,
    title: item.title,
    projectId: item.projectId,
    projectName: item.projectName,
    workspace: item.workspace,
    stepCount: item.stepCount,
    updateTime: item.updateTime,
    waitingForUser: item.waitingForUser,
    isRunning: item.isRunning,
    url: item.url,
  };
}

export async function getAgyEnrichedStatus(
  baseUrl: string,
  opts: { mountPrefix?: string } = {},
): Promise<AgyEnrichedHealth> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const health = await fetchAgyHealthRaw(baseUrl);
  if (!health.hubOnline) {
    return {
      ...health,
      waitingCount: 0,
      runningTasks: [],
      waitingTasks: [],
      recentTasks: [],
    };
  }
  try {
    const tasks = await listAgyConversations(baseUrl, { status: 'all', limit: 30, mountPrefix });
    const runningTasks = tasks.filter((t) => t.isRunning).map(compactTask);
    const waitingTasks = tasks.filter((t) => t.waitingForUser).map(compactTask);
    const recentTasks = tasks.slice(0, 5).map(compactTask);
    return {
      ...health,
      runningCount: Math.max(health.runningCount, runningTasks.length),
      waitingCount: waitingTasks.length,
      runningTasks,
      waitingTasks,
      recentTasks,
    };
  } catch (err) {
    return {
      ...health,
      waitingCount: 0,
      runningTasks: [],
      waitingTasks: [],
      recentTasks: [],
      enrichmentWarning: err instanceof Error ? err.message : String(err),
    };
  }
}
