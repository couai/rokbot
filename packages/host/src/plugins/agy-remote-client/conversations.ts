import { compactSummary, stripFileScheme } from './formatting.js';
import { listAgyProjects, resolveAgyProjectId, type AgyProjectInfo } from './projects.js';
import { callConnectRpc, asConnectRpc, type AgyRpcEndpoint, RPC_TIMEOUT_MS, type AgyConnectRpcFn } from './transport.js';
import { DEFAULT_AGY_MOUNT_PREFIX } from './upstream.js';

export interface AgyConversationSummary {
  id: string;
  title: string;
  summary: string;
  projectId: string | null;
  projectName: string | null;
  workspace: string | null;
  runState: string;
  cascadeStatus: string | null;
  isRunning: boolean;
  waitingForUser: boolean;
  stepCount: number | null;
  createTime: string | null;
  updateTime: string;
  archived: boolean;
  pinned: boolean;
  starred: boolean;
  tags: string[];
  url: string;
}

function safeTimestampMs(value: unknown): number {
  if (!value) return 0;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

export async function getAllCascadeTrajectoriesWithRpc(
  rpc: AgyConnectRpcFn,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<Record<string, Record<string, unknown>>> {
  const res = await rpc(
    '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
    {},
    timeoutMs,
  );
  return res?.trajectorySummaries && typeof res.trajectorySummaries === 'object'
    ? (res.trajectorySummaries as Record<string, Record<string, unknown>>)
    : {};
}

export async function getAllCascadeTrajectories(
  baseUrl: AgyRpcEndpoint,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<Record<string, Record<string, unknown>>> {
  return getAllCascadeTrajectoriesWithRpc(asConnectRpc(baseUrl), timeoutMs);
}

export function normalizeConversationItem(
  conv: Record<string, unknown>,
  traj: Record<string, unknown> | undefined,
  projectMap: Map<string, AgyProjectInfo>,
  mountPrefix: string,
): AgyConversationSummary {
  const id = String(conv?.id || '').trim();
  const metadata = (conv?.metadata ?? {}) as Record<string, unknown>;
  const state = (conv?.state ?? {}) as Record<string, unknown>;
  const annotations = (conv?.annotations ?? {}) as Record<string, unknown>;
  const projectId = String(metadata.projectId || '').trim();
  const projectName = projectId ? projectMap.get(projectId)?.name || '' : '';
  const runState = String(state.runState || 'RUN_STATE_IDLE');
  const cascadeStatus = String(traj?.status || '');
  const title = compactSummary(annotations.title || state.summary || traj?.summary || '未命名对话', 100);
  const summary = compactSummary(state.summary || traj?.summary || '', 240);
  const workspaces = Array.isArray(traj?.workspaces) ? (traj.workspaces as Array<Record<string, unknown>>) : [];
  const workspace = stripFileScheme(workspaces[0]?.workspaceFolderAbsoluteUri);
  const isRunning = runState === 'RUN_STATE_RUNNING' || cascadeStatus === 'CASCADE_RUN_STATUS_RUNNING';
  const waitingForUser = cascadeStatus === 'CASCADE_RUN_STATUS_WAITING_FOR_USER';
  const tags = Array.isArray(annotations.tags)
    ? (annotations.tags as string[])
    : Array.isArray(metadata.tags)
      ? (metadata.tags as string[])
      : [];
  return {
    id,
    title,
    summary,
    projectId: projectId || null,
    projectName: projectName || null,
    workspace: workspace || null,
    runState,
    cascadeStatus: cascadeStatus || null,
    isRunning,
    waitingForUser,
    stepCount: typeof traj?.stepCount === 'number' ? traj.stepCount : null,
    createTime: (typeof metadata.createTime === 'string' ? metadata.createTime : null)
      ?? (typeof traj?.createdTime === 'string' ? traj.createdTime : null),
    updateTime: String(state.updateTime || traj?.lastModifiedTime || ''),
    archived: Boolean(annotations.archived),
    pinned: Boolean(annotations.pinned),
    starred: Boolean(annotations.starred),
    tags,
    url: `${mountPrefix}/c/${encodeURIComponent(id)}`,
  };
}

export async function listAgyConversations(
  baseUrl: AgyRpcEndpoint,
  opts: {
    projectId?: string;
    projectName?: string;
    defaultProjectId?: string;
    status?: string;
    query?: string;
    includeArchived?: boolean;
    limit?: number;
    mountPrefix?: string;
  } = {},
): Promise<AgyConversationSummary[]> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const safeLimit = Math.max(1, Math.min(100, Number.isFinite(Number(opts.limit)) ? Math.floor(Number(opts.limit)) : 20));
  const resolvedProjectId =
    opts.projectId || opts.projectName
      ? await resolveAgyProjectId(baseUrl, {
          projectId: opts.projectId,
          projectName: opts.projectName,
          defaultProjectId: opts.defaultProjectId,
        })
      : undefined;

  const listBody: Record<string, unknown> = {
    pageSize: Math.min(100, Math.max(safeLimit * 3, 40)),
    includeArchived: Boolean(opts.includeArchived),
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
  };

  const [convRes, trajRes, projectsRes] = await Promise.allSettled([
    callConnectRpc(baseUrl, '/product.v1.ConversationService/ListConversations', listBody),
    getAllCascadeTrajectories(baseUrl),
    listAgyProjects(baseUrl, { mountPrefix }),
  ]);

  if (convRes.status === 'rejected') {
    throw convRes.reason;
  }

  const rawList = Array.isArray(convRes.value?.conversations)
    ? (convRes.value.conversations as Array<Record<string, unknown>>)
    : [];
  const trajMap = trajRes.status === 'fulfilled' ? trajRes.value : {};
  const projectMap = new Map(
    (projectsRes.status === 'fulfilled' ? projectsRes.value : []).map((p) => [p.id, p]),
  );

  const normalized = rawList
    .filter((c) => c?.id)
    .map((c) => normalizeConversationItem(c, trajMap[String(c.id)], projectMap, mountPrefix));

  const statusFilter = String(opts.status || 'all').trim().toLowerCase();
  const qLow = String(opts.query || '').trim().toLowerCase();

  const filtered = normalized.filter((item) => {
    if (statusFilter === 'running' && !item.isRunning) return false;
    if (statusFilter === 'waiting' && !item.waitingForUser) return false;
    if (statusFilter === 'active' && !(item.isRunning || item.waitingForUser)) return false;
    if (statusFilter === 'idle' && (item.isRunning || item.waitingForUser)) return false;
    if (qLow) {
      const hay = `${item.id} ${item.title} ${item.summary} ${item.projectName ?? ''} ${item.workspace ?? ''}`.toLowerCase();
      if (!hay.includes(qLow)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const rankA = a.waitingForUser ? 2 : a.isRunning ? 1 : 0;
    const rankB = b.waitingForUser ? 2 : b.isRunning ? 1 : 0;
    if (rankB !== rankA) return rankB - rankA;
    return safeTimestampMs(b.updateTime) - safeTimestampMs(a.updateTime);
  });

  return filtered.slice(0, safeLimit);
}
