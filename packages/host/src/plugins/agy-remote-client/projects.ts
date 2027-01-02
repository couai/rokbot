import { compactSummary, stripFileScheme } from './formatting.js';
import { asConnectRpc, type AgyRpcEndpoint, type AgyConnectRpcFn } from './transport.js';
import { DEFAULT_AGY_MOUNT_PREFIX } from './upstream.js';

const SYSTEM_PROJECT_IDS = new Set(['default-cli-project', 'outside-of-project']);

export interface AgyProjectInfo {
  id: string;
  name: string;
  folders: string[];
  defaultBranch: string | null;
  isSystemBucket: boolean;
  url: string;
}

function folderBasename(p: string): string {
  if (!p) return '';
  const cleaned = p.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function normalizeProject(raw: Record<string, unknown>, idFallback: string, mountPrefix: string): AgyProjectInfo {
  const id = String(raw?.id || idFallback || '').trim();
  const resources = (
    (raw?.projectResources as Record<string, unknown> | undefined)?.resources ?? []
  ) as Array<Record<string, unknown>>;
  const folders: string[] = [];
  let defaultBranch = '';
  for (const r of Array.isArray(resources) ? resources : []) {
    const gf = (r?.gitFolder ?? r?.folder ?? null) as Record<string, unknown> | null;
    if (gf?.folderUri) {
      const p = stripFileScheme(gf.folderUri);
      if (p && !folders.includes(p)) folders.push(p);
    }
    if (!defaultBranch && typeof gf?.defaultBranch === 'string' && gf.defaultBranch) {
      defaultBranch = gf.defaultBranch;
    }
  }
  const name = String(raw?.name || (folders[0] ? folderBasename(folders[0]) : id) || id).trim();
  return {
    id,
    name,
    folders,
    defaultBranch: defaultBranch || null,
    isSystemBucket: SYSTEM_PROJECT_IDS.has(id),
    url: `${mountPrefix}/?project=${encodeURIComponent(id)}`,
  };
}

export async function listAgyProjectsWithRpc(
  rpc: AgyConnectRpcFn,
  opts: { mountPrefix?: string } = {},
): Promise<AgyProjectInfo[]> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const listed = await rpc('/exa.language_server_pb.LanguageServerService/ListProjects', {});
  const ids = Array.isArray(listed?.projectIds)
    ? listed.projectIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : [];
  if (ids.length === 0) return [];

  let projectsRaw: Array<Record<string, unknown>> = [];
  try {
    const read = await rpc('/exa.language_server_pb.LanguageServerService/ReadProjects', { ids });
    if (Array.isArray(read?.projects)) {
      projectsRaw = read.projects as Array<Record<string, unknown>>;
    }
  } catch {
    const settled = await Promise.allSettled(
      ids.map((id) => rpc('/exa.language_server_pb.LanguageServerService/ReadProject', { id })),
    );
    projectsRaw = settled.map((item, idx) =>
      item.status === 'fulfilled' && item.value?.project && typeof item.value.project === 'object'
        ? (item.value.project as Record<string, unknown>)
        : { id: ids[idx]! },
    );
  }

  const byId = new Map<string, AgyProjectInfo>();
  for (const raw of projectsRaw) {
    const norm = normalizeProject(raw, String(raw?.id ?? ''), mountPrefix);
    if (norm.id) byId.set(norm.id, norm);
  }
  const result = ids.map((id) => byId.get(id) ?? normalizeProject({ id }, id, mountPrefix));
  return result.sort((a, b) => {
    if (a.isSystemBucket !== b.isSystemBucket) return a.isSystemBucket ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

export async function listAgyProjects(
  baseUrl: AgyRpcEndpoint,
  opts: { mountPrefix?: string } = {},
): Promise<AgyProjectInfo[]> {
  return listAgyProjectsWithRpc(asConnectRpc(baseUrl), opts);
}

export async function resolveAgyProjectId(
  baseUrl: AgyRpcEndpoint,
  opts: { projectId?: string; projectName?: string; defaultProjectId?: string } = {},
): Promise<string | undefined> {
  const explicitId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
  if (explicitId) return explicitId;
  const query = typeof opts.projectName === 'string' ? opts.projectName.trim() : '';
  if (query) {
    const qLow = query.toLowerCase();
    const projects = await listAgyProjects(baseUrl);
    const byId = projects.find((p) => p.id.toLowerCase() === qLow);
    if (byId) return byId.id;
    const byExactName = projects.find((p) => p.name.toLowerCase() === qLow);
    if (byExactName) return byExactName.id;
    const byBasename = projects.find((p) => p.folders.some((f) => folderBasename(f).toLowerCase() === qLow));
    if (byBasename) return byBasename.id;
    const bySub = projects.find(
      (p) => p.name.toLowerCase().includes(qLow) || p.folders.some((f) => f.toLowerCase().includes(qLow)),
    );
    if (bySub) return bySub.id;
    throw new Error(`Project not found matching "${query}"`);
  }
  const fallback = typeof opts.defaultProjectId === 'string' ? opts.defaultProjectId.trim() : '';
  return fallback || undefined;
}

/**
 * Resolve `projectId`, `projectName`, `title`, and `workspace` for a conversation
 * over any Connect-RPC transport (HTTP or Tunnel) so trigger events carry full metadata.
 */
export async function resolveAgyConversationProjectMeta(
  rpc: AgyConnectRpcFn,
  opts: {
    conversationId: string;
    title?: string;
    workspace?: string;
    projectId?: string;
    projectName?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    requireHierarchy?: boolean;
    projects?: AgyProjectInfo[];
    mountPrefix?: string;
  },
): Promise<{
  projectId?: string;
  projectName?: string;
  title?: string;
  workspace?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  projects?: AgyProjectInfo[];
}> {
  const convId = String(opts.conversationId || '').trim();
  let projectId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
  let projectName = typeof opts.projectName === 'string' ? opts.projectName.trim() : '';
  let title = typeof opts.title === 'string' ? opts.title.trim() : '';
  let parentConversationId = typeof opts.parentConversationId === 'string' ? opts.parentConversationId.trim() : '';
  let rootConversationId = typeof opts.rootConversationId === 'string' ? opts.rootConversationId.trim() : '';
  const workspace = typeof opts.workspace === 'string' ? opts.workspace.trim() : '';
  let projects = opts.projects;

  const extractConvFields = (conv: Record<string, unknown> | undefined) => {
    if (!conv || typeof conv !== 'object') return;
    const target = (conv.conversation && typeof conv.conversation === 'object'
      ? conv.conversation
      : conv) as Record<string, unknown>;
    const meta = (target.metadata ?? {}) as Record<string, unknown>;
    const ann = (target.annotations ?? {}) as Record<string, unknown>;
    const st = (target.state ?? {}) as Record<string, unknown>;
    if (!projectId && typeof meta.projectId === 'string' && meta.projectId.trim()) {
      projectId = meta.projectId.trim();
    }
    if (!parentConversationId && typeof meta.parentConversationId === 'string' && meta.parentConversationId.trim()) {
      parentConversationId = meta.parentConversationId.trim();
    }
    if (!rootConversationId && typeof meta.rootConversationId === 'string' && meta.rootConversationId.trim()) {
      rootConversationId = meta.rootConversationId.trim();
    }
    if (!title) {
      const candidate = String(ann.title || st.summary || '').trim();
      if (candidate) title = compactSummary(candidate, 100);
    }
  };

  if (convId && (!projectId || !title || (opts.requireHierarchy && !parentConversationId && !rootConversationId))) {
    try {
      const conv = await rpc('/product.v1.ConversationService/GetConversation', { conversationId: convId }, 3_500);
      extractConvFields(conv);
    } catch {
      // fallback to ListConversations below
    }
    if (!projectId) {
      try {
        const listed = await rpc(
          '/product.v1.ConversationService/ListConversations',
          { pageSize: 40, includeArchived: true },
          3_500,
        );
        const items = Array.isArray(listed?.conversations)
          ? (listed.conversations as Array<Record<string, unknown>>)
          : [];
        const matched = items.find((c) => String(c?.id || '').trim() === convId);
        extractConvFields(matched);
      } catch {
        // best-effort fallback
      }
    }
  }

  if (!projectName || (!projectId && workspace)) {
    if (!projects) {
      try {
        projects = await listAgyProjectsWithRpc(rpc, { mountPrefix: opts.mountPrefix });
      } catch {
        projects = undefined;
      }
    }
    if (projects && projects.length > 0) {
      if (projectId) {
        const byId = projects.find((p) => p.id === projectId);
        if (byId?.name) projectName = byId.name;
      }
      if (!projectId && workspace) {
        const normWs = workspace.replace(/\/+$/, '');
        const byFolder = projects.find((p) =>
          p.folders.some((f) => {
            const nf = f.replace(/\/+$/, '');
            return nf === normWs || normWs.startsWith(`${nf}/`);
          }),
        );
        if (byFolder) {
          projectId = byFolder.id;
          if (!projectName && byFolder.name) projectName = byFolder.name;
        }
      }
    }
    if (!projectName && workspace) {
      projectName = folderBasename(workspace);
    }
  }

  return {
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(title ? { title } : {}),
    ...(workspace ? { workspace } : {}),
    ...(parentConversationId ? { parentConversationId } : {}),
    ...(rootConversationId ? { rootConversationId } : {}),
    ...(projects ? { projects } : {}),
  };
}
