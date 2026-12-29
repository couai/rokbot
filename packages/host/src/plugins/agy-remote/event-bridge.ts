import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';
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
