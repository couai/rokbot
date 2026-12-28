import type { ServerResponse } from 'node:http';
import type { HostDatabase, UserRole } from '../storage/db.js';
import { uuid } from '../util/ids.js';

const MAX_SSE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const MAX_REPLAY_EVENTS = 150;
const MAX_REPLAY_BYTES = 512 * 1024;

export interface BufferedEvent {
  id: string;
  channel: string;
  payload: unknown;
  /** Optional owner user id for scoping; admins see all, members see matching userId or undefined. */
  ownerUserId?: string;
  /** Optional agentId for per-user agent visibility checks. */
  agentId?: string;
  createdAtMs: number;
}

interface EventSubscriber {
  id: string;
  res: ServerResponse;
  userId: string;
  deviceId: string | null;
  role: UserRole;
  channels: Set<string> | null; // null = all
  slimAvatars: boolean;
  timer: NodeJS.Timeout;
}

interface NotificationSubscriber {
  id: string;
  res: ServerResponse;
  userId: string;
  deviceId: string | null;
  foreground: boolean;
  timer: NodeJS.Timeout;
}

interface SimpleSseSubscriber {
  id: string;
  res: ServerResponse;
  userId: string;
  timer: NodeJS.Timeout;
}

export class EventBus {
  private readonly buffer: BufferedEvent[] = [];
  private readonly maxBuffer = 2000;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly notifSubscribers = new Set<NotificationSubscriber>();
  private readonly pluginSubscribers = new Set<SimpleSseSubscriber>();
  private readonly notifSettingsSubscribers = new Set<SimpleSseSubscriber>();
  private readonly keepaliveMs: number;

  constructor(
    private readonly db: HostDatabase,
    opts: { keepaliveMs?: number } = {},
  ) {
    this.keepaliveMs = opts.keepaliveMs ?? 15_000;
  }

  closeAll(): void {
    for (const sub of this.subscribers) {
      clearInterval(sub.timer);
      sub.res.end();
    }
    this.subscribers.clear();
    for (const sub of this.notifSubscribers) {
      clearInterval(sub.timer);
      sub.res.end();
    }
    this.notifSubscribers.clear();
    for (const sub of this.pluginSubscribers) {
      clearInterval(sub.timer);
      sub.res.end();
    }
    this.pluginSubscribers.clear();
    for (const sub of this.notifSettingsSubscribers) {
      clearInterval(sub.timer);
      sub.res.end();
    }
    this.notifSettingsSubscribers.clear();
  }

  disconnectUser(userId: string): void {
    for (const sub of [...this.subscribers]) {
      if (sub.userId === userId) {
        clearInterval(sub.timer);
        this.subscribers.delete(sub);
        try {
          sub.res.end();
        } catch {
          // ignore
        }
      }
    }
    for (const sub of [...this.notifSubscribers]) {
      if (sub.userId === userId) {
        clearInterval(sub.timer);
        this.notifSubscribers.delete(sub);
        try {
          sub.res.end();
        } catch {
          // ignore
        }
      }
    }
    for (const sub of [...this.pluginSubscribers]) {
      if (sub.userId === userId) {
        clearInterval(sub.timer);
        this.pluginSubscribers.delete(sub);
        try {
          sub.res.end();
        } catch {
          // ignore
        }
      }
    }
    for (const sub of [...this.notifSettingsSubscribers]) {
      if (sub.userId === userId) {
        clearInterval(sub.timer);
        this.notifSettingsSubscribers.delete(sub);
        try {
          sub.res.end();
        } catch {
          // ignore
        }
      }
    }
  }

  hasForegroundClient(userId: string): boolean {
    for (const sub of this.notifSubscribers) {
      if (sub.userId === userId && sub.foreground) return true;
    }
    return false;
  }

  getOnlineDeviceIds(): Set<string> {
    const ids = new Set<string>();
    for (const sub of this.subscribers) {
      if (sub.deviceId) ids.add(sub.deviceId);
    }
    for (const sub of this.notifSubscribers) {
      if (sub.deviceId) ids.add(sub.deviceId);
    }
    return ids;
  }

  publish(
    channel: string,
    payload: unknown,
    opts: { ownerUserId?: string; agentId?: string } = {},
  ): string {
    // API_CONTRACT §7.2: voice-call-stream is never delivered to devices
    if (channel === 'voice-call-stream') return '';

    const id = uuid();
    const evt: BufferedEvent = {
      id,
      channel,
      payload,
      ownerUserId: opts.ownerUserId,
      agentId: opts.agentId,
      createdAtMs: Date.now(),
    };
    const isStreamingTranscriptUpdate =
      channel === 'transcript' &&
      payload !== null &&
      typeof payload === 'object' &&
      (payload as { type?: unknown }).type === 'updated' &&
      typeof (payload as { agentId?: unknown }).agentId === 'string' &&
      (payload as { entry?: { id?: unknown; streaming?: unknown } }).entry?.streaming === true &&
      typeof (payload as { entry?: { id?: unknown } }).entry?.id === 'string';
    const lastEvt = this.buffer.length > 0 ? this.buffer[this.buffer.length - 1] : undefined;
    if (
      isStreamingTranscriptUpdate &&
      lastEvt &&
      lastEvt.channel === 'transcript' &&
      lastEvt.payload !== null &&
      typeof lastEvt.payload === 'object' &&
      (lastEvt.payload as { type?: unknown }).type === 'updated' &&
      (lastEvt.payload as { agentId?: unknown }).agentId === (payload as { agentId?: unknown }).agentId &&
      (lastEvt.payload as { entry?: { streaming?: unknown } }).entry?.streaming === true &&
      (lastEvt.payload as { entry?: { id?: unknown } }).entry?.id ===
        (payload as { entry?: { id?: unknown } }).entry?.id
    ) {
      this.buffer[this.buffer.length - 1] = evt;
    } else {
      this.buffer.push(evt);
      if (this.buffer.length > this.maxBuffer) {
        this.buffer.shift();
      }
    }

    for (const sub of this.subscribers) {
      if (!this.canSeeEvent(sub, evt)) continue;
      const outPayload = this.transformPayloadForSubscriber(sub, channel, payload);
      this.writeSseFrame(sub.res, id, { channel, payload: outPayload });
    }
    return id;
  }

  publishAgentsSnapshot(forUserId?: string): void {
    // Emit a fresh agents snapshot, scoped per subscriber
    const id = uuid();
    const evt: BufferedEvent = {
      id,
      channel: 'agents',
      payload: { __dynamicAgents: true },
      ownerUserId: forUserId,
      createdAtMs: Date.now(),
    };
    this.buffer.push(evt);
    if (this.buffer.length > this.maxBuffer) this.buffer.shift();

    for (const sub of this.subscribers) {
      if (sub.channels && !sub.channels.has('agents')) continue;
      if (forUserId && sub.role !== 'admin' && sub.userId !== forUserId) continue;
      const payload = this.buildAgentsPayloadForUser(sub.userId, sub.role, sub.slimAvatars);
      this.writeSseFrame(sub.res, id, { channel: 'agents', payload });
    }
  }

  publishNotification(
    userId: string,
    notification: {
      id: string;
      type: string;
      agentId: string;
      title: string;
      body: string;
      createdAt: string;
      deepLink: string;
      [key: string]: unknown;
    },
  ): void {
    const frame =
      `id: ${notification.id}\n` +
      `event: notification\n` +
      `data: ${JSON.stringify(notification)}\n\n`;
    for (const sub of [...this.notifSubscribers]) {
      if (sub.userId === userId) {
        try {
          sub.res.write(frame);
        } catch {
          this.notifSubscribers.delete(sub);
        }
      }
    }
  }

  publishPluginEvent(payload: unknown): void {
    const id = uuid();
    const frame = `id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sub of [...this.pluginSubscribers]) {
      try {
        sub.res.write(frame);
      } catch {
        this.pluginSubscribers.delete(sub);
      }
    }
  }

  publishNotificationSettingsEvent(userId: string, payload: unknown): void {
    const id = uuid();
    const frame = `id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sub of [...this.notifSettingsSubscribers]) {
      if (sub.userId === userId) {
        try {
          sub.res.write(frame);
        } catch {
          this.notifSettingsSubscribers.delete(sub);
        }
      }
    }
  }

  subscribeEvents(params: {
    res: ServerResponse;
    userId: string;
    deviceId?: string | null;
    role: UserRole;
    channelsQuery?: string | null;
    lastEventId?: string | null;
    slimAvatars: boolean;
  }): void {
    const { res, userId, deviceId = null, role, channelsQuery, lastEventId, slimAvatars } = params;
    const channels =
      channelsQuery && channelsQuery.trim().length > 0
        ? new Set(
            channelsQuery
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean),
          )
        : null;

    res.setTimeout?.(0);
    res.socket?.setTimeout?.(0);
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true, this.keepaliveMs);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');

    const timer = setInterval(() => {
      try {
        res.write(':ping\n\n');
      } catch {
        // handled on close
      }
    }, this.keepaliveMs);

    const sub: EventSubscriber = {
      id: uuid(),
      res,
      userId,
      deviceId,
      role,
      channels,
      slimAvatars,
      timer,
    };
    this.subscribers.add(sub);

    res.on('close', () => {
      clearInterval(timer);
      this.subscribers.delete(sub);
    });

    const replayEnd = this.buffer.length;

    // Initial box-disk-pressure frame if subscribed (recorded in buffer so Last-Event-ID can anchor to it)
    const anchorId = uuid();
    if (!channels || channels.has('box-disk-pressure')) {
      this.buffer.push({
        id: anchorId,
        channel: 'box-disk-pressure',
        payload: null,
        ownerUserId: userId,
        createdAtMs: Date.now(),
      });
      if (this.buffer.length > this.maxBuffer) this.buffer.shift();
      this.writeSseFrame(res, anchorId, { channel: 'box-disk-pressure', payload: null });
    }

    const sendFreshSnapshots = () => {
      if (!channels || channels.has('agents')) {
        const payload = this.buildAgentsPayloadForUser(userId, role, slimAvatars);
        this.writeSseFrame(res, uuid(), { channel: 'agents', payload });
      }
      if (!channels || channels.has('tray')) {
        this.writeSseFrame(res, uuid(), {
          channel: 'tray',
          payload: { trays: this.db.listTrays(userId) },
        });
      }
    };

    // Replay missed frames if Last-Event-ID is provided
    if (lastEventId && lastEventId.trim().length > 0) {
      const trimmedId = lastEventId.trim();
      const shifted = this.buffer.length < replayEnd + (channels && !channels.has('box-disk-pressure') ? 0 : 1) ? 1 : 0;
      const effectiveReplayEnd = Math.max(0, replayEnd - shifted);
      let idx = -1;
      for (let i = 0; i < effectiveReplayEnd; i++) {
        if (this.buffer[i]!.id === trimmedId) {
          idx = i;
          break;
        }
      }
      const anchorEvt = idx >= 0 ? this.buffer[idx] : undefined;
      const anchorVisible =
        anchorEvt !== undefined && this.canSeeEvent({ ...sub, channels: null }, anchorEvt);
      if (idx >= 0 && anchorVisible) {
        const frames: string[] = [];
        let count = 0;
        let totalBytes = 0;
        let overflowed = false;
        for (let i = idx + 1; i < effectiveReplayEnd; i++) {
          const evt = this.buffer[i]!;
          if (!this.canSeeEvent(sub, evt)) continue;
          const outPayload = this.transformPayloadForSubscriber(sub, evt.channel, evt.payload);
          const chunk = `id: ${evt.id}\ndata: ${JSON.stringify({ channel: evt.channel, payload: outPayload })}\n\n`;
          count += 1;
          totalBytes += Buffer.byteLength(chunk, 'utf8');
          if (count > MAX_REPLAY_EVENTS || totalBytes > MAX_REPLAY_BYTES) {
            overflowed = true;
            break;
          }
          frames.push(chunk);
        }
        if (overflowed) {
          sendFreshSnapshots();
        } else {
          for (const frame of frames) {
            try {
              if (res.writableEnded || res.destroyed) return;
              if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
                res.destroy();
                return;
              }
              res.write(frame);
            } catch {
              return;
            }
          }
        }
      } else {
        // Evicted, unknown, or cross-user Last-Event-ID: send fresh snapshots
        sendFreshSnapshots();
      }
    }
  }

  subscribeNotifications(params: {
    res: ServerResponse;
    userId: string;
    deviceId: string | null;
    foreground: boolean;
    lastEventId?: string | null;
  }): void {
    const { res, userId, deviceId, foreground, lastEventId } = params;
    res.setTimeout?.(0);
    res.socket?.setTimeout?.(0);
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true, this.keepaliveMs);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');

    const timer = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        // handled on close
      }
    }, this.keepaliveMs);

    const sub: NotificationSubscriber = {
      id: uuid(),
      res,
      userId,
      deviceId,
      foreground,
      timer,
    };
    this.notifSubscribers.add(sub);

    res.on('close', () => {
      clearInterval(timer);
      this.notifSubscribers.delete(sub);
    });

    if (lastEventId && lastEventId.trim().length > 0) {
      const target = this.db.db
        .prepare('SELECT created_at_ms FROM notifications WHERE id = ? AND user_id = ?')
        .get(lastEventId.trim(), userId) as { created_at_ms: number } | undefined;
      if (target) {
        const missed = this.db.db
          .prepare(
            'SELECT id, type, agent_id, title, body, created_at_iso, deep_link FROM notifications WHERE user_id = ? AND created_at_ms > ? ORDER BY created_at_ms ASC LIMIT 100',
          )
          .all(userId, target.created_at_ms) as Record<string, unknown>[];
        for (const r of missed) {
          const notif = {
            id: String(r.id),
            type: String(r.type),
            agentId: String(r.agent_id),
            title: String(r.title),
            body: String(r.body),
            createdAt: String(r.created_at_iso),
            deepLink: String(r.deep_link),
          };
          res.write(`id: ${notif.id}\nevent: notification\ndata: ${JSON.stringify(notif)}\n\n`);
        }
      }
    }
  }

  subscribeSimpleStream(
    kind: 'plugins' | 'notification-settings',
    res: ServerResponse,
    userId: string,
    initialPayload?: unknown,
  ): void {
    res.setTimeout?.(0);
    res.socket?.setTimeout?.(0);
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true, this.keepaliveMs);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');
    if (initialPayload !== undefined) {
      res.write(`id: ${uuid()}\ndata: ${JSON.stringify(initialPayload)}\n\n`);
    }
    const timer = setInterval(() => {
      try {
        res.write(':ping\n\n');
      } catch {
        // ignore
      }
    }, this.keepaliveMs);
    const sub: SimpleSseSubscriber = { id: uuid(), res, userId, timer };
    const set = kind === 'plugins' ? this.pluginSubscribers : this.notifSettingsSubscribers;
    set.add(sub);
    res.on('close', () => {
      clearInterval(timer);
      set.delete(sub);
    });
  }

  private canSeeEvent(sub: EventSubscriber, evt: BufferedEvent): boolean {
    if (sub.channels && !sub.channels.has(evt.channel)) return false;
    // Fail-closed operational channels: admin-only unless explicitly owned by subscriber
    if (evt.channel === 'forever-box' || evt.channel === 'desktop-update-command' || evt.channel === 'desktop-update-status') {
      if (evt.ownerUserId) return evt.ownerUserId === sub.userId;
      return sub.role === 'admin';
    }
    // Personal-scope enforcement: even admin daily app receives ONLY their own user/agent events
    if (evt.ownerUserId && evt.ownerUserId !== sub.userId) {
      return false;
    }
    if (evt.agentId) {
      const rec = this.db.getAgentRecord(evt.agentId);
      // Fail-closed: if agent was deleted or belongs to another user, do not leak event
      if (!rec || rec.ownerUserId !== sub.userId) {
        return false;
      }
    }
    if (
      evt.channel === 'host-settings' &&
      !evt.ownerUserId &&
      !evt.agentId &&
      evt.payload &&
      typeof evt.payload === 'object' &&
      Array.isArray((evt.payload as { fields?: unknown }).fields)
    ) {
      return true;
    }
    if (
      (evt.channel === 'host-settings' || evt.channel === 'profile' || evt.channel === 'activity-inbox' || evt.channel === 'automations') &&
      !evt.ownerUserId &&
      !evt.agentId
    ) {
      return false;
    }
    return true;
  }

  private scopePayloadForSubscriber(sub: EventSubscriber, channel: string, payload: unknown): unknown {
    if (!payload || typeof payload !== 'object') return payload;
    const p = payload as Record<string, unknown>;
    let cachedAllowedIds: Set<string> | null = null;
    const getAllowedIds = (): Set<string> => {
      if (!cachedAllowedIds) {
        cachedAllowedIds = new Set(this.db.listOwnedAgentRecords(sub.userId).map((a) => a.id));
      }
      return cachedAllowedIds;
    };

    if (channel === 'model-config' && typeof p.changedAgentId === 'string' && !getAllowedIds().has(p.changedAgentId)) {
      const { changedAgentId: _omit, ...rest } = p;
      return rest;
    }

    if (channel === 'host-settings') {
      const needsAllowed = Array.isArray(p.pinnedAgentIds) || Array.isArray(p.sidebarSections);
      if (!needsAllowed) return payload;
      const allowedIds = getAllowedIds();
      const copy: Record<string, unknown> = { ...p };
      if (Array.isArray(copy.pinnedAgentIds)) {
        copy.pinnedAgentIds = copy.pinnedAgentIds.filter((id) => typeof id === 'string' && allowedIds.has(id));
      }
      if (Array.isArray(copy.sidebarSections)) {
        copy.sidebarSections = copy.sidebarSections.map((sec) => {
          if (!sec || typeof sec !== 'object') return sec;
          const s = sec as Record<string, unknown>;
          return Array.isArray(s.agentIds)
            ? { ...s, agentIds: s.agentIds.filter((id) => typeof id === 'string' && allowedIds.has(id)) }
            : sec;
        });
      }
      return copy;
    }

    if (Array.isArray(p.namedBots)) {
      const allowedIds = getAllowedIds();
      return {
        ...p,
        namedBots: p.namedBots.filter((b) => {
          if (!b || typeof b !== 'object') return false;
          const bid = (b as Record<string, unknown>).id;
          return typeof bid === 'string' && allowedIds.has(bid);
        }),
      };
    }
    return payload;
  }

  private buildAgentsPayloadForUser(userId: string, _role: UserRole, slimAvatars: boolean) {
    // Personal data-plane default: always emit ONLY owned Bots for the subscriber (even admin)
    const records = this.db.listOwnedAgentRecords(userId);
    const agents = records.map((r) => this.db.toAgentSummary(r, slimAvatars));
    const active = agents.find((a) => a.isActive) ?? agents[0] ?? null;
    return { agents, activeAgentId: active?.id ?? null };
  }

  private transformPayloadForSubscriber(sub: EventSubscriber, channel: string, payload: unknown): unknown {
    const scoped = this.scopePayloadForSubscriber(sub, channel, payload);
    if (channel === 'agents' && scoped && typeof scoped === 'object') {
      const p = scoped as Record<string, unknown>;
      if (p.__dynamicAgents) {
        return this.buildAgentsPayloadForUser(sub.userId, sub.role, sub.slimAvatars);
      }
      if (sub.slimAvatars && Array.isArray(p.agents)) {
        return {
          ...p,
          agents: p.agents.map((a) =>
            a && typeof a === 'object' ? { ...(a as Record<string, unknown>), avatarDataUrl: null } : a,
          ),
        };
      }
    }
    if (channel === 'agent-upserted' && sub.slimAvatars && scoped && typeof scoped === 'object') {
      const p = scoped as Record<string, unknown>;
      if (p.agent && typeof p.agent === 'object') {
        return {
          ...p,
          agent: { ...(p.agent as Record<string, unknown>), avatarDataUrl: null },
        };
      }
    }
    return scoped;
  }

  private writeSseFrame(res: ServerResponse, id: string, data: unknown): void {
    try {
      if (res.writableEnded || res.destroyed) return;
      if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        res.destroy();
        return;
      }
      res.write(`id: ${id}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // closed socket handled on close listener
    }
  }
}
