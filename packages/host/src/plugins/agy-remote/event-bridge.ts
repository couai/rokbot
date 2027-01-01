import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';
import type { LiveWorkerSummary } from '../../storage/repos/context.js';
import {
  assertConnectRpcResponse,
  createHttpConnectRpc,
  getAllCascadeTrajectoriesWithRpc,
  resolveAgyConversationProjectMeta,
  type AgyConnectRpcFn,
  type AgyProjectInfo,
} from '../agy-remote-client.js';
import type { AgyTunnelSession } from '../agy-tunnel.js';
import type { PluginTriggerEngine } from '../triggers.js';
import type { RemotePluginHost } from '../types.js';
import { AGY_REMOTE_MOUNT_PREFIX, AGY_REMOTE_PLUGIN_ID } from './constants.js';
import { resolveAgyTarget, resolveAgyUpstreamUrl, type AgyRuntimeContext } from './discovery.js';
import {
  extractHierarchyFromObject,
  inspectMainTaskActiveSubtasks,
  isChildConversation,
} from './task-hierarchy.js';

type AgyBridgeTarget =
  | { kind: 'http'; key: string; url: string; ownerUserId?: string; machineId?: string }
  | { kind: 'tunnel'; key: string; session: AgyTunnelSession; ownerUserId: string; machineId: string };

interface ConvMetaCacheEntry {
  ts: number;
  hierarchyTs?: number;
  hierarchyChecked?: boolean;
  projectId?: string;
  projectName?: string;
  title?: string;
  workspace?: string;
  parentConversationId?: string;
  rootConversationId?: string;
}

interface TrajStateEntry {
  conversationId: string;
  ownerUserId?: string;
  rawStatus: string;
  effectiveStatus: 'running' | 'waiting_for_user' | 'idle';
  runningSince: number;
  title: string;
  stepCount: number | null;
  subtaskWaiting: boolean;
  activeSubtaskCount: number;
  subtaskDetail?: string;
  idleSettlingSince: number;
}

interface RecentWatchEntry {
  conversationId: string;
  ownerUserId: string;
  agentId: string;
  title?: string;
  startedAtMs: number;
  optimisticUntilMs: number;
}

const META_TTL_MS = 60_000;
const HIERARCHY_TTL_MS = 10 * 60_000;
const MAX_PROJECTS_CACHE_ENTRIES = 64;
const MAX_CONV_META_CACHE_ENTRIES = 512;
const MAX_WARN_LAST_AT_ENTRIES = 256;
const WARN_STALE_TTL_MS = 10 * 60_000;
const DEFAULT_SUBTASK_SETTLE_MS = 8_000;
const DEFAULT_OPTIMISTIC_START_GRACE_MS = 20_000;
export const MAX_AGY_SSE_BUFFER_CHARS = 1024 * 1024;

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

function stripTriggerNamePrefix(name: string | undefined): string {
  if (!name) return '';
  return name.replace(/^(?:完成提醒|跟进提醒)\s*[·•-]\s*/, '').trim();
}

/**
 * Optional SSE & trajectory polling bridge forwarding `task_done` / `waiting_for_user`
 * events from local/remote agy-remote targets (HTTP or WS tunnel) into RokBot's
 * notifications feed & PluginTriggerEngine. Also projects active watched remote tasks
 * into the owning Bot's live working status.
 */
export class AgyRemoteEventBridge {
  private stopped = true;
  private req: http.ClientRequest | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollPromise: Promise<void> | null = null;
  private readonly pollIntervalMs: number;
  private readonly subtaskSettleMs: number;
  private readonly optimisticStartGraceMs: number;
  private readonly maxSseBufferChars: number;
  private readonly onAgentWorkChanged?: (agentId: string) => void;
  private readonly now: () => number;
  private readonly initializedTargets = new Set<string>();
  private readonly trajStates = new Map<string, TrajStateEntry>();
  private readonly tunnelSseControllers = new Map<string, AbortController>();
  private readonly projectsCache = new Map<string, { ts: number; projects: AgyProjectInfo[] }>();
  private readonly convMetaCache = new Map<string, ConvMetaCacheEntry>();
  private readonly recentWatches = new Map<string, RecentWatchEntry>();
  private readonly dispatchedTasks = new Map<string, RecentWatchEntry>();
  private readonly lastPublishedWorkSig = new Map<string, string>();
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
    opts?: {
      pollIntervalMs?: number;
      subtaskSettleMs?: number;
      optimisticStartGraceMs?: number;
      maxSseBufferChars?: number;
      onAgentWorkChanged?: (agentId: string) => void;
      now?: () => number;
    },
  ) {
    this.pollIntervalMs = Math.max(100, opts?.pollIntervalMs ?? 5_000);
    this.subtaskSettleMs = Math.max(0, opts?.subtaskSettleMs ?? DEFAULT_SUBTASK_SETTLE_MS);
    this.optimisticStartGraceMs = Math.max(0, opts?.optimisticStartGraceMs ?? DEFAULT_OPTIMISTIC_START_GRACE_MS);
    this.maxSseBufferChars = Math.max(1024, opts?.maxSseBufferChars ?? MAX_AGY_SSE_BUFFER_CHARS);
    this.onAgentWorkChanged = opts?.onAgentWorkChanged;
    this.now = opts?.now ?? (() => Date.now());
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

  noteTaskDispatched(info: {
    conversationId: string;
    agentId?: string;
    ownerUserId: string;
    title?: string;
  }): void {
    const convId = info.conversationId.trim();
    const ownerUserId = info.ownerUserId.trim();
    if (!convId || !ownerUserId) return;
    const now = this.now();
    const key = `${ownerUserId}::${convId}`;
    const prev = this.dispatchedTasks.get(key) ?? this.recentWatches.get(key);
    const title = info.title?.trim() || prev?.title;
    const entry: RecentWatchEntry = {
      conversationId: convId,
      ownerUserId,
      agentId: info.agentId?.trim() ?? prev?.agentId ?? '',
      ...(title ? { title } : {}),
      startedAtMs: prev?.startedAtMs ?? now,
      optimisticUntilMs: now + this.optimisticStartGraceMs,
    };
    this.recentWatches.set(key, entry);
    this.dispatchedTasks.set(key, entry);
    this.syncWatchedAgentsProgress(entry.agentId ? [entry.agentId] : undefined);
  }

  noteTaskCancelled(conversationId: string): void {
    const convId = conversationId.trim();
    if (!convId) return;
    for (const [k, watch] of this.recentWatches) {
      if (watch.conversationId === convId) {
        this.recentWatches.delete(k);
      }
    }
    for (const [k, entry] of this.dispatchedTasks) {
      if (entry.conversationId === convId) {
        this.dispatchedTasks.delete(k);
      }
    }
    for (const state of this.trajStates.values()) {
      if (state.conversationId === convId) {
        state.effectiveStatus = 'idle';
        state.subtaskWaiting = false;
        state.activeSubtaskCount = 0;
        state.subtaskDetail = undefined;
        state.idleSettlingSince = 0;
      }
    }
    this.syncWatchedAgentsProgress();
  }

  private clearRecentWatchForConv(conversationId: string, ownerUserId?: string): void {
    for (const [k, watch] of this.recentWatches) {
      if (watch.conversationId !== conversationId) continue;
      if (ownerUserId && watch.ownerUserId !== ownerUserId) continue;
      this.recentWatches.delete(k);
    }
  }

  private clearDispatchedTaskForConv(conversationId: string, ownerUserId?: string): void {
    for (const [k, entry] of this.dispatchedTasks) {
      if (entry.conversationId !== conversationId) continue;
      if (ownerUserId && entry.ownerUserId !== ownerUserId) continue;
      this.dispatchedTasks.delete(k);
    }
  }

  getLiveWorkersForAgent(agentId: string): LiveWorkerSummary[] {
    const agent = this.db.getAgentRecord(agentId);
    if (!agent) return [];

    const matchingByConv = new Map<string, { triggerName: string; fallbackTitle?: string }>();
    if (this.triggers && typeof this.triggers.listEnabledTriggers === 'function') {
      const enabledTriggers = this.triggers.listEnabledTriggers(AGY_REMOTE_PLUGIN_ID);
      for (const t of enabledTriggers) {
        if (t.agentId !== agentId) continue;
        if (t.ownerUserId !== agent.ownerUserId) continue;
        const convId = t.conversationId.trim();
        if (!convId) continue;
        if (!t.events.includes('task_done') && !t.events.includes('*')) continue;
        if (!matchingByConv.has(convId)) {
          matchingByConv.set(convId, { triggerName: t.name });
        }
      }
    }
    for (const d of this.dispatchedTasks.values()) {
      if (d.agentId !== agentId) continue;
      if (d.ownerUserId !== agent.ownerUserId) continue;
      if (!matchingByConv.has(d.conversationId)) {
        matchingByConv.set(d.conversationId, { triggerName: '', fallbackTitle: d.title });
      }
    }
    if (matchingByConv.size === 0) return [];

    const now = this.now();
    const out: LiveWorkerSummary[] = [];
    for (const [convId, { triggerName, fallbackTitle }] of matchingByConv) {
      let runningEntry: TrajStateEntry | undefined;
      for (const entry of this.trajStates.values()) {
        if (entry.conversationId !== convId) continue;
        if (entry.effectiveStatus !== 'running') continue;
        if (entry.ownerUserId && entry.ownerUserId !== agent.ownerUserId) continue;
        runningEntry = entry;
        break;
      }

      const watchKey = `${agent.ownerUserId}::${convId}`;
      const watch = this.recentWatches.get(watchKey);
      const dispatched = this.dispatchedTasks.get(watchKey);
      const optimisticActive = Boolean(watch && now < watch.optimisticUntilMs);
      if (!runningEntry && !optimisticActive) continue;

      let cachedTitle = '';
      for (const [mk, meta] of this.convMetaCache) {
        if (mk.endsWith(`::${convId}`) && meta.title) {
          cachedTitle = meta.title;
          break;
        }
      }

      const title =
        runningEntry?.title ||
        cachedTitle ||
        watch?.title ||
        fallbackTitle ||
        stripTriggerNamePrefix(triggerName) ||
        `反重力任务 ${convId.slice(0, 8)}`;

      const lastActivity =
        runningEntry?.subtaskWaiting && runningEntry.activeSubtaskCount > 0
          ? `反重力执行中（${runningEntry.activeSubtaskCount} 个子任务）`
          : runningEntry?.subtaskWaiting && runningEntry.idleSettlingSince > 0
            ? '反重力汇总中'
            : '反重力远程执行中';

      const startedAtMs = runningEntry?.runningSince || watch?.startedAtMs || dispatched?.startedAtMs || now;
      out.push({
        kind: 'agy-remote',
        workId: `agy:${convId}`,
        title,
        status: 'running',
        elapsedMs: Math.max(0, now - startedAtMs),
        toolCallCount: Math.max(0, runningEntry?.stepCount ?? 0),
        lastActivity,
        stalled: false,
        startedAtMs,
        background: true,
      });
    }
    return out;
  }

  syncWatchedAgentsProgress(extraAgentIds?: Iterable<string>): void {
    const candidateIds = new Set<string>();
    if (extraAgentIds) {
      for (const id of extraAgentIds) {
        if (id && id.trim()) candidateIds.add(id.trim());
      }
    }
    for (const id of this.lastPublishedWorkSig.keys()) {
      candidateIds.add(id);
    }
    if (this.triggers && typeof this.triggers.listEnabledTriggers === 'function') {
      for (const t of this.triggers.listEnabledTriggers(AGY_REMOTE_PLUGIN_ID)) {
        if (t.agentId && t.conversationId) {
          candidateIds.add(t.agentId);
        }
      }
    }
    for (const watch of this.recentWatches.values()) {
      if (watch.agentId) candidateIds.add(watch.agentId);
    }
    for (const entry of this.dispatchedTasks.values()) {
      if (entry.agentId) candidateIds.add(entry.agentId);
    }

    for (const agentId of candidateIds) {
      const workers = this.getLiveWorkersForAgent(agentId);
      const sig = workers.map((w) => `${w.workId}|${w.title}|${w.lastActivity}`).join(';');
      const prevSig = this.lastPublishedWorkSig.get(agentId) ?? '';
      if (sig === prevSig) continue;
      if (sig) {
        this.lastPublishedWorkSig.set(agentId, sig);
      } else {
        this.lastPublishedWorkSig.delete(agentId);
      }
      try {
        this.onAgentWorkChanged?.(agentId);
      } catch (err) {
        this.warnThrottled(`sync:${agentId}`, `onAgentWorkChanged failed for ${agentId}`, err);
      }
    }
  }

  private hasExplicitConversationTrigger(conversationId: string, ownerUserId?: string): boolean {
    if (!this.triggers || typeof this.triggers.listEnabledTriggers !== 'function' || !conversationId) return false;
    return this.triggers.listEnabledTriggers(AGY_REMOTE_PLUGIN_ID).some((t) => {
      if (ownerUserId && t.ownerUserId !== ownerUserId) return false;
      return t.conversationId.trim() === conversationId;
    });
  }

  private pruneCaches(now: number): void {
    for (const [k, v] of this.projectsCache) {
      if (now - v.ts >= META_TTL_MS) this.projectsCache.delete(k);
    }
    for (const [k, v] of this.convMetaCache) {
      const metaExpired = now - v.ts >= META_TTL_MS;
      const hierarchyExpired = !v.hierarchyTs || now - v.hierarchyTs >= HIERARCHY_TTL_MS;
      if (metaExpired && hierarchyExpired) this.convMetaCache.delete(k);
    }
    for (const [k, ts] of this.warnLastAt) {
      if (now - ts >= WARN_STALE_TTL_MS) this.warnLastAt.delete(k);
    }
  }

  private setProjectsCache(key: string, projects: AgyProjectInfo[], now: number): void {
    this.projectsCache.delete(key);
    if (this.projectsCache.size >= MAX_PROJECTS_CACHE_ENTRIES) {
      for (const [k, v] of this.projectsCache) {
        if (now - v.ts >= META_TTL_MS) this.projectsCache.delete(k);
      }
      while (this.projectsCache.size >= MAX_PROJECTS_CACHE_ENTRIES) {
        const oldest = this.projectsCache.keys().next().value;
        if (oldest === undefined) break;
        this.projectsCache.delete(oldest);
      }
    }
    this.projectsCache.set(key, { ts: now, projects });
  }

  private setConvMetaCache(key: string, entry: ConvMetaCacheEntry, now: number): void {
    this.convMetaCache.delete(key);
    if (this.convMetaCache.size >= MAX_CONV_META_CACHE_ENTRIES) {
      for (const [k, v] of this.convMetaCache) {
        const metaExpired = now - v.ts >= META_TTL_MS;
        const hierarchyExpired = !v.hierarchyTs || now - v.hierarchyTs >= HIERARCHY_TTL_MS;
        if (metaExpired && hierarchyExpired) this.convMetaCache.delete(k);
      }
      while (this.convMetaCache.size >= MAX_CONV_META_CACHE_ENTRIES) {
        const oldest = this.convMetaCache.keys().next().value;
        if (oldest === undefined) break;
        this.convMetaCache.delete(oldest);
      }
    }
    this.convMetaCache.set(key, entry);
  }

  private warnThrottled(key: string, message: string, err?: unknown, intervalMs = 60_000): void {
    const now = this.now();
    const prev = this.warnLastAt.get(key) ?? 0;
    if (now - prev < intervalMs) return;
    this.warnLastAt.delete(key);
    if (this.warnLastAt.size >= MAX_WARN_LAST_AT_ENTRIES) {
      const staleCutoff = Math.max(intervalMs, WARN_STALE_TTL_MS);
      for (const [k, ts] of this.warnLastAt) {
        if (now - ts >= staleCutoff) this.warnLastAt.delete(k);
      }
      while (this.warnLastAt.size >= MAX_WARN_LAST_AT_ENTRIES) {
        const oldest = this.warnLastAt.keys().next().value;
        if (oldest === undefined) break;
        this.warnLastAt.delete(oldest);
      }
    }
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

  private getCachedHierarchy(
    targetKey: string,
    conversationId: string,
    trajInfo?: Record<string, unknown>,
  ): { parentConversationId?: string; rootConversationId?: string; checked: boolean } {
    const fromTraj = extractHierarchyFromObject(trajInfo);
    const cached = this.convMetaCache.get(`${targetKey}::${conversationId}`);
    const now = this.now();
    const hierarchyValid = Boolean(
      cached?.hierarchyChecked && cached.hierarchyTs && now - cached.hierarchyTs < HIERARCHY_TTL_MS,
    );
    const parentConversationId = fromTraj.parentConversationId || (hierarchyValid ? cached?.parentConversationId : undefined);
    const rootConversationId = fromTraj.rootConversationId || (hierarchyValid ? cached?.rootConversationId : undefined);
    const checked = Boolean(fromTraj.parentConversationId || fromTraj.rootConversationId || hierarchyValid);
    return {
      ...(parentConversationId ? { parentConversationId } : {}),
      ...(rootConversationId ? { rootConversationId } : {}),
      checked,
    };
  }

  private async resolveConversationMeta(
    target: AgyBridgeTarget | null,
    rawInfo: Record<string, unknown>,
    opts: { trajInfo?: Record<string, unknown>; requireHierarchy?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const trajInfo = opts.trajInfo;
    const conversationId = String(rawInfo.conversationId ?? rawInfo.id ?? '').trim();
    const trajMeta = (trajInfo?.metadata ?? {}) as Record<string, unknown>;
    const rawHierarchy = extractHierarchyFromObject(rawInfo);
    const trajHierarchy = extractHierarchyFromObject(trajInfo);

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
    let parentConversationId = rawHierarchy.parentConversationId || trajHierarchy.parentConversationId || '';
    let rootConversationId = rawHierarchy.rootConversationId || trajHierarchy.rootConversationId || '';

    if (target && conversationId) {
      const cacheKey = `${target.key}::${conversationId}`;
      const now = this.now();
      const cached = this.convMetaCache.get(cacheKey);
      const projectCacheValid = Boolean(cached && now - cached.ts < META_TTL_MS);
      const hierarchyCacheValid = Boolean(
        cached?.hierarchyChecked && cached.hierarchyTs && now - cached.hierarchyTs < HIERARCHY_TTL_MS,
      );

      if (projectCacheValid) {
        projectId = projectId || cached?.projectId || '';
        projectName = projectName || cached?.projectName || '';
        title = title || cached?.title || '';
        workspace = workspace || cached?.workspace || '';
      }
      if (hierarchyCacheValid) {
        parentConversationId = parentConversationId || cached?.parentConversationId || '';
        rootConversationId = rootConversationId || cached?.rootConversationId || '';
      }

      const needProject = !projectId || !projectName;
      const needHierarchy = Boolean(
        opts.requireHierarchy && !parentConversationId && !rootConversationId && !hierarchyCacheValid,
      );

      if (needProject || needHierarchy) {
        try {
          const cachedProjects = this.projectsCache.get(target.key);
          const projects = cachedProjects && now - cachedProjects.ts < META_TTL_MS ? cachedProjects.projects : undefined;
          const resolved = await resolveAgyConversationProjectMeta(this.createRpcCaller(target), {
            conversationId,
            title,
            workspace,
            projectId,
            projectName,
            parentConversationId: parentConversationId || undefined,
            rootConversationId: rootConversationId || undefined,
            requireHierarchy: needHierarchy,
            projects,
            mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
          });
          if (resolved.projects) {
            this.setProjectsCache(target.key, resolved.projects, now);
          }
          projectId = resolved.projectId || projectId;
          projectName = resolved.projectName || projectName;
          title = resolved.title || title;
          workspace = resolved.workspace || workspace;
          parentConversationId = resolved.parentConversationId || parentConversationId;
          rootConversationId = resolved.rootConversationId || rootConversationId;
          const nextEntry: ConvMetaCacheEntry = {
            ts: now,
            ...(projectId ? { projectId } : {}),
            ...(projectName ? { projectName } : {}),
            ...(title ? { title } : {}),
            ...(workspace ? { workspace } : {}),
            ...(parentConversationId ? { parentConversationId } : cached?.parentConversationId ? { parentConversationId: cached.parentConversationId } : {}),
            ...(rootConversationId ? { rootConversationId } : cached?.rootConversationId ? { rootConversationId: cached.rootConversationId } : {}),
            ...(needHierarchy || cached?.hierarchyChecked
              ? { hierarchyChecked: true, hierarchyTs: now }
              : {}),
          };
          this.setConvMetaCache(cacheKey, nextEntry, now);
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
      ...(parentConversationId ? { parentConversationId } : {}),
      ...(rootConversationId ? { rootConversationId } : {}),
      ...(target?.machineId && rawInfo.machineId === undefined ? { machineId: target.machineId } : {}),
    };
  }

  private async enrichEventPayload(
    target: AgyBridgeTarget | null,
    rawInfo: Record<string, unknown>,
    trajInfo?: Record<string, unknown>,
    requireHierarchy = true,
  ): Promise<Record<string, unknown>> {
    return this.resolveConversationMeta(target, rawInfo, { trajInfo, requireHierarchy });
  }

  private async dispatchEvent(
    target: AgyBridgeTarget | null,
    eventName: 'task_done' | 'waiting_for_user',
    rawInfo: Record<string, unknown>,
    opts: {
      ownerUserId?: string;
      machineId?: string;
      broadcast?: boolean;
      trajInfo?: Record<string, unknown>;
      alreadyVerifiedMainDone?: boolean;
    } = {},
  ): Promise<void> {
    const convKey = String(rawInfo.conversationId ?? rawInfo.id ?? '').trim();
    const enriched = await this.enrichEventPayload(target, rawInfo, opts.trajInfo, true);
    const resolvedOwner =
      opts.ownerUserId ??
      target?.ownerUserId ??
      ((this.db.db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at_ms ASC LIMIT 1").get() as { id?: string } | undefined)?.id);

    const hierarchy = extractHierarchyFromObject(enriched);
    const isChild = Boolean(convKey && isChildConversation(convKey, hierarchy));

    if (isChild) {
      // Child/subagent completions never broadcast global task_done and only wake exact child-pinned triggers.
      if (!this.hasExplicitConversationTrigger(convKey, resolvedOwner)) {
        return;
      }
      if (!this.recordDispatchedDedupe(target?.key ?? 'global', eventName, convKey)) {
        return;
      }
      this.clearRecentWatchForConv(convKey, resolvedOwner);
      this.clearDispatchedTaskForConv(convKey, resolvedOwner);
      await this.emitToTriggers(eventName, enriched, resolvedOwner, { explicitConversationOnly: true });
      this.syncWatchedAgentsProgress();
      return;
    }

    if (eventName === 'task_done' && target && convKey && !opts.alreadyVerifiedMainDone) {
      const subtasks = await inspectMainTaskActiveSubtasks(this.createRpcCaller(target), {
        conversationId: convKey,
      });
      if (subtasks.hasActiveSubtasks) {
        const stateKey = `${target.key}::${convKey}`;
        const prev = this.trajStates.get(stateKey);
        const now = this.now();
        const title = String(enriched.title ?? prev?.title ?? '').trim().slice(0, 100);
        this.trajStates.set(stateKey, {
          conversationId: convKey,
          ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
          rawStatus: prev?.rawStatus ?? 'CASCADE_RUN_STATUS_IDLE',
          effectiveStatus: 'running',
          runningSince: prev?.runningSince || now,
          title,
          stepCount: prev?.stepCount ?? null,
          subtaskWaiting: true,
          activeSubtaskCount: subtasks.activeChildCount + subtasks.activeBgStepCount,
          subtaskDetail: subtasks.detail,
          idleSettlingSince: 0,
        });
        this.syncWatchedAgentsProgress();
        return;
      }
    }

    if (convKey && !this.recordDispatchedDedupe(target?.key ?? 'global', eventName, convKey)) {
      return;
    }

    if (eventName === 'task_done' && convKey) {
      this.clearRecentWatchForConv(convKey, resolvedOwner);
      this.clearDispatchedTaskForConv(convKey, resolvedOwner);
    }

    const machineId = opts.machineId ?? target?.machineId;
    if (opts.broadcast && eventName === 'task_done') {
      this.broadcastTaskDone(
        enriched as { id?: string; title?: string; elapsedSec?: number },
        machineId,
        opts.ownerUserId ?? target?.ownerUserId,
      );
    }
    await this.emitToTriggers(eventName, enriched, resolvedOwner);
    if (eventName === 'task_done') {
      this.syncWatchedAgentsProgress();
    }
  }

  private recordDispatchedDedupe(targetKey: string, eventName: string, convKey: string): boolean {
    const dedupeKey = `${targetKey}:${eventName}:${convKey}`;
    const now = this.now();
    const prevAt = this.recentDispatchedEvents.get(dedupeKey) ?? 0;
    if (now - prevAt < 5_000) {
      return false;
    }
    this.recentDispatchedEvents.set(dedupeKey, now);
    if (this.recentDispatchedEvents.size > 256) {
      for (const [k, ts] of this.recentDispatchedEvents) {
        if (now - ts >= 10_000) this.recentDispatchedEvents.delete(k);
      }
    }
    return true;
  }

  private emitToTriggers(
    eventName: 'task_done' | 'waiting_for_user',
    info: Record<string, unknown>,
    ownerUserId?: string,
    opts?: { explicitConversationOnly?: boolean },
  ): Promise<unknown> | void {
    if (!this.triggers) return;
    if (opts?.explicitConversationOnly) {
      const convId = String(info.conversationId ?? info.id ?? '').trim();
      if (!convId || !this.hasExplicitConversationTrigger(convId, ownerUserId)) return;
    }
    return this.triggers
      .handleEvent({
        pluginId: AGY_REMOTE_PLUGIN_ID,
        event: eventName,
        ownerUserId,
        ...(opts?.explicitConversationOnly ? { explicitConversationOnly: true } : {}),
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
    // Clean up trajStates for any target that disappeared even before initialization completed.
    for (const sk of [...this.trajStates.keys()]) {
      const sepIdx = sk.indexOf('::');
      if (sepIdx > 0 && !activeKeys.has(sk.slice(0, sepIdx))) {
        this.trajStates.delete(sk);
      }
    }

    const now = this.now();
    this.pruneCaches(now);
    for (const [wk, watch] of this.recentWatches) {
      if (now >= watch.optimisticUntilMs) {
        this.recentWatches.delete(wk);
      }
    }

    if (plugin.config.forwardNotificationsToRokBot !== false) {
      this.syncTunnelSseConnections(targets);
    } else {
      for (const ctrl of this.tunnelSseControllers.values()) ctrl.abort();
      this.tunnelSseControllers.clear();
    }

    if (plugin.config.pollWaitingTasks !== false && targets.length > 0) {
      await Promise.allSettled(targets.map((target) => this.pollTargetTrajectories(target)));
    }

    const postPollNow = this.now();
    for (const [dk, entry] of this.dispatchedTasks) {
      if (postPollNow < entry.optimisticUntilMs) continue;
      let stillActive = false;
      for (const state of this.trajStates.values()) {
        if (state.conversationId !== entry.conversationId) continue;
        if (state.ownerUserId && state.ownerUserId !== entry.ownerUserId) continue;
        if (state.effectiveStatus === 'running' || state.effectiveStatus === 'waiting_for_user') {
          stillActive = true;
          break;
        }
      }
      if (!stillActive) {
        this.dispatchedTasks.delete(dk);
      }
    }

    this.syncWatchedAgentsProgress();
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
    if (backoffUntil > this.now()) return;
    try {
      const rpc = this.createRpcCaller(target);
      const trajMap = await getAllCascadeTrajectoriesWithRpc(rpc, 4_000);
      this.pollBackoffUntil.delete(target.key);
      const now = this.now();
      const targetInitialized = this.initializedTargets.has(target.key);

      // Remove stale trajStates entries that disappeared from trajMap for this target.
      const prefix = `${target.key}::`;
      for (const sk of [...this.trajStates.keys()]) {
        if (!sk.startsWith(prefix)) continue;
        const entryId = sk.slice(prefix.length);
        if (!(entryId in trajMap)) {
          this.trajStates.delete(sk);
        }
      }

      // Resolve hierarchy for currently active trajectories so we can index running children by parent/root.
      const activeIds: string[] = [];
      for (const [id, info] of Object.entries(trajMap)) {
        if (!id || !info || typeof info !== 'object') continue;
        const status = String(info.status ?? 'CASCADE_RUN_STATUS_IDLE');
        if (status === 'CASCADE_RUN_STATUS_RUNNING' || status === 'CASCADE_RUN_STATUS_WAITING_FOR_USER') {
          activeIds.push(id);
        }
      }
      const runningDescendantsByParent = new Map<string, Set<string>>();
      const addDescendant = (parentId: string | undefined, childId: string) => {
        if (!parentId || parentId === childId) return;
        let set = runningDescendantsByParent.get(parentId);
        if (!set) {
          set = new Set();
          runningDescendantsByParent.set(parentId, set);
        }
        set.add(childId);
      };
      // Bounded concurrency resolution for active trajectories (cap to 24 per cycle).
      const toResolve = activeIds.slice(0, 24);
      const CONCURRENCY = 6;
      for (let i = 0; i < toResolve.length; i += CONCURRENCY) {
        const batch = toResolve.slice(i, i + CONCURRENCY);
        await Promise.allSettled(
          batch.map(async (id) => {
            const info = trajMap[id]!;
            const resolved = await this.resolveConversationMeta(
              target,
              { id, conversationId: id },
              { trajInfo: info, requireHierarchy: true },
            );
            const h = extractHierarchyFromObject(resolved);
            addDescendant(h.parentConversationId, id);
            addDescendant(h.rootConversationId, id);
          }),
        );
      }

      for (const [id, info] of Object.entries(trajMap)) {
        if (!id || !info || typeof info !== 'object') continue;
        const rawStatus = String(info.status ?? 'CASCADE_RUN_STATUS_IDLE');
        const title = String(info.summary ?? '').trim().slice(0, 100);
        const stepCount = typeof info.stepCount === 'number' && Number.isFinite(info.stepCount) ? info.stepCount : null;
        const stateKey = `${target.key}::${id}`;
        const prev = this.trajStates.get(stateKey);

        let hierarchy = this.getCachedHierarchy(target.key, id, info);
        const isRunningRaw = rawStatus === 'CASCADE_RUN_STATUS_RUNNING';
        const isWaitingRaw = rawStatus === 'CASCADE_RUN_STATUS_WAITING_FOR_USER';

        // Handle child/subagent trajectories strictly: never broadcast, never fire wildcard/project triggers.
        if (isChildConversation(id, hierarchy)) {
          const childEffective: 'running' | 'waiting_for_user' | 'idle' = isWaitingRaw
            ? 'waiting_for_user'
            : isRunningRaw
              ? 'running'
              : 'idle';
          if (targetInitialized && prev) {
            if (isWaitingRaw && prev.effectiveStatus !== 'waiting_for_user') {
              await this.dispatchEvent(
                target,
                'waiting_for_user',
                { id, conversationId: id, title: title || prev.title, ...hierarchy },
                { trajInfo: info },
              );
            } else if (prev.effectiveStatus === 'running' && !isRunningRaw && !isWaitingRaw) {
              const elapsedSec = prev.runningSince ? Math.round((now - prev.runningSince) / 1000) : undefined;
              await this.dispatchEvent(
                target,
                'task_done',
                { id, conversationId: id, title: title || prev.title, elapsedSec, ...hierarchy },
                { trajInfo: info },
              );
            }
          }
          this.trajStates.set(stateKey, {
            conversationId: id,
            ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
            rawStatus,
            effectiveStatus: childEffective,
            runningSince:
              childEffective === 'running'
                ? prev?.effectiveStatus === 'running'
                  ? prev.runningSince
                  : now
                : 0,
            title: title || prev?.title || '',
            stepCount,
            subtaskWaiting: false,
            activeSubtaskCount: 0,
            idleSettlingSince: 0,
          });
          continue;
        }

        const knownRunningChildIds = runningDescendantsByParent.get(id);
        const knownChildCount = knownRunningChildIds?.size ?? 0;

        if (isRunningRaw) {
          this.clearRecentWatchForConv(id, target.ownerUserId);
          this.trajStates.set(stateKey, {
            conversationId: id,
            ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
            rawStatus,
            effectiveStatus: 'running',
            runningSince: prev?.effectiveStatus === 'running' ? prev.runningSince : now,
            title: title || prev?.title || '',
            stepCount,
            subtaskWaiting: false,
            activeSubtaskCount: knownChildCount,
            idleSettlingSince: 0,
          });
          continue;
        }

        if (isWaitingRaw) {
          this.clearRecentWatchForConv(id, target.ownerUserId);
          if (targetInitialized && prev && prev.effectiveStatus !== 'waiting_for_user') {
            await this.dispatchEvent(
              target,
              'waiting_for_user',
              { id, conversationId: id, title: title || prev.title },
              { trajInfo: info },
            );
          }
          this.trajStates.set(stateKey, {
            conversationId: id,
            ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
            rawStatus,
            effectiveStatus: 'waiting_for_user',
            runningSince: 0,
            title: title || prev?.title || '',
            stepCount,
            subtaskWaiting: false,
            activeSubtaskCount: knownChildCount,
            idleSettlingSince: 0,
          });
          continue;
        }

        // rawStatus is IDLE (or other non-running state).
        if (prev && prev.effectiveStatus === 'running') {
          if (!hierarchy.checked) {
            const resolved = await this.resolveConversationMeta(
              target,
              { id, conversationId: id },
              { trajInfo: info, requireHierarchy: true },
            );
            hierarchy = { ...extractHierarchyFromObject(resolved), checked: true };
            if (isChildConversation(id, hierarchy)) {
              if (targetInitialized) {
                const elapsedSec = prev.runningSince ? Math.round((now - prev.runningSince) / 1000) : undefined;
                await this.dispatchEvent(
                  target,
                  'task_done',
                  { id, conversationId: id, title: title || prev.title, elapsedSec, ...hierarchy },
                  { trajInfo: info },
                );
              }
              this.trajStates.set(stateKey, {
                conversationId: id,
                ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
                rawStatus,
                effectiveStatus: 'idle',
                runningSince: 0,
                title: title || prev.title,
                stepCount,
                subtaskWaiting: false,
                activeSubtaskCount: 0,
                idleSettlingSince: 0,
              });
              continue;
            }
          }

          const subtasks = await inspectMainTaskActiveSubtasks(rpc, {
            conversationId: id,
            trajMap,
            stepCount,
            knownRunningChildIds,
          });

          if (subtasks.hasActiveSubtasks) {
            this.trajStates.set(stateKey, {
              conversationId: id,
              ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
              rawStatus,
              effectiveStatus: 'running',
              runningSince: prev.runningSince || now,
              title: title || prev.title,
              stepCount,
              subtaskWaiting: true,
              activeSubtaskCount: subtasks.activeChildCount + subtasks.activeBgStepCount,
              subtaskDetail: subtasks.detail,
              idleSettlingSince: 0,
            });
            continue;
          }

          if (prev.subtaskWaiting && this.subtaskSettleMs > 0) {
            if (prev.idleSettlingSince === 0) {
              this.trajStates.set(stateKey, {
                conversationId: id,
                ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
                rawStatus,
                effectiveStatus: 'running',
                runningSince: prev.runningSince || now,
                title: title || prev.title,
                stepCount,
                subtaskWaiting: true,
                activeSubtaskCount: 0,
                subtaskDetail: undefined,
                idleSettlingSince: now,
              });
              continue;
            }
            if (now - prev.idleSettlingSince < this.subtaskSettleMs) {
              this.trajStates.set(stateKey, {
                ...prev,
                rawStatus,
                title: title || prev.title,
                stepCount,
              });
              continue;
            }
          }

          // Confirmed main-task completion.
          this.trajStates.set(stateKey, {
            conversationId: id,
            ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
            rawStatus,
            effectiveStatus: 'idle',
            runningSince: 0,
            title: title || prev.title,
            stepCount,
            subtaskWaiting: false,
            activeSubtaskCount: 0,
            idleSettlingSince: 0,
          });
          if (targetInitialized) {
            const elapsedSec = prev.runningSince ? Math.round((now - prev.runningSince) / 1000) : undefined;
            await this.dispatchEvent(
              target,
              'task_done',
              { id, conversationId: id, title: title || prev.title, elapsedSec },
              { trajInfo: info, alreadyVerifiedMainDone: true },
            );
          }
          continue;
        }

        // Not previously running, but active child descendants exist (e.g. Host restarted mid-delegation).
        if (knownChildCount > 0) {
          this.trajStates.set(stateKey, {
            conversationId: id,
            ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
            rawStatus,
            effectiveStatus: 'running',
            runningSince: now,
            title: title || prev?.title || '',
            stepCount,
            subtaskWaiting: true,
            activeSubtaskCount: knownChildCount,
            idleSettlingSince: 0,
          });
          continue;
        }

        this.trajStates.set(stateKey, {
          conversationId: id,
          ...(target.ownerUserId ? { ownerUserId: target.ownerUserId } : {}),
          rawStatus,
          effectiveStatus: 'idle',
          runningSince: 0,
          title: title || prev?.title || '',
          stepCount,
          subtaskWaiting: false,
          activeSubtaskCount: 0,
          idleSettlingSince: 0,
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
        this.pollBackoffUntil.set(target.key, this.now() + 30_000);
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
    const maxChars = this.maxSseBufferChars;
    let buf = '';
    let eventName = '';
    let discardingLongLine = false;
    return (chunk: string | Buffer) => {
      const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (discardingLongLine) {
        const nl = piece.indexOf('\n');
        if (nl < 0) return;
        buf = piece.slice(nl + 1);
        discardingLongLine = false;
        eventName = '';
      } else if (buf.length + piece.length > maxChars && !piece.includes('\n')) {
        buf = '';
        eventName = '';
        discardingLongLine = true;
        this.warnThrottled(`sse-cap:${target.key}`, `SSE buffer exceeded ${maxChars} chars; dropping oversized line`);
        return;
      } else {
        buf += piece;
      }

      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        if (idx > maxChars) {
          buf = buf.slice(idx + 1);
          eventName = '';
          this.warnThrottled(`sse-cap:${target.key}`, `SSE line exceeded ${maxChars} chars; dropping line`);
          continue;
        }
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

      if (buf.length > maxChars) {
        buf = '';
        eventName = '';
        discardingLongLine = true;
        this.warnThrottled(`sse-cap:${target.key}`, `SSE buffer exceeded ${maxChars} chars; dropping oversized line`);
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
    const now = this.now();
    // Scope notifications strictly to tunnel owner, or admins only for host-local targets
    const users = ownerUserId
      ? ([{ id: ownerUserId }] as Array<{ id: string }>)
      : (this.db.db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as Array<{ id: string }>);
    const createdAtIso = new Date(now).toISOString();
    const activityPayloadJson = JSON.stringify({
      pluginId: 'agy-remote',
      conversationId: info.id,
      machineId,
      deepLink,
    });
    const insertNotifStmt = this.db.db.prepare(
      `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
       VALUES (?, ?, ?, 'plugin', ?, ?, ?, ?, ?)`,
    );
    let insertActivityStmt: { run: (...params: unknown[]) => unknown } | null = null;
    try {
      insertActivityStmt = this.db.db.prepare<unknown[]>(
        `INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'agy-remote', 'plugin-task', ?, ?, 'unread', ?, ?, ?)`,
      );
    } catch {
      // tolerate schema variations if activity_inbox table is absent
    }

    const entries = users.map((u) => ({ userId: u.id, id: `agy-done-${crypto.randomUUID()}` }));
    this.db.db.transaction(() => {
      for (const item of entries) {
        try {
          insertNotifStmt.run(item.id, item.userId, 'agy-remote', title, body, deepLink, createdAtIso, now);
        } catch (err) {
          this.warnThrottled('notif:insert', 'Failed to persist agy-remote notification', err);
        }
        if (insertActivityStmt) {
          try {
            insertActivityStmt.run(`act-${item.id}`, item.userId, title, body, activityPayloadJson, now, now);
          } catch {
            // tolerate schema variations if activity_inbox table is absent
          }
        }
      }
    })();

    for (const item of entries) {
      this.bus.publishNotification(item.userId, {
        id: item.id,
        type: 'plugin',
        agentId: 'agy-remote',
        title,
        body,
        deepLink,
        createdAt: createdAtIso,
        read: false,
      });
    }
  }
}
