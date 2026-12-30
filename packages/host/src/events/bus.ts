import type { ServerResponse } from 'node:http';
import type { HostDatabase, UserRole } from '../storage/db.js';
import { uuid } from '../util/ids.js';

const MAX_SSE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const MAX_REPLAY_EVENTS = 150;
const MAX_REPLAY_BYTES = 512 * 1024;
const MAX_RETIRED_ANCHORS = 4096;

export interface BufferedEvent {
  id: string;
  seq: number;
  channel: string;
  payload: unknown;
  /** Personal events are owner-scoped even for admins. */
  ownerUserId?: string;
  /** Optional agentId for per-user agent visibility checks. */
  agentId?: string;
  createdAtMs: number;
}

type ReplayAnchor = Pick<BufferedEvent, 'seq' | 'channel' | 'ownerUserId' | 'agentId'>;
type SseFrame = Pick<BufferedEvent, 'id' | 'channel' | 'payload'>;

function bufferedEventId(): string {
  // Node can return UUIDs as trees of concatenated strings. Flatten the ASCII
  // once for long-lived replay events and anchors, keeping the exact wire ID.
  return Buffer.from(uuid(), 'ascii').toString('ascii');
}

function serializeFrame({ id, channel, payload }: SseFrame): string {
  return `id: ${id}\ndata: ${JSON.stringify({ channel, payload })}\n\n`;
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
  private currentSeq = 0;
  private readonly retiredAnchors = new Map<string, ReplayAnchor>();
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

  hasBackgroundNotificationClient(userId: string): boolean {
    for (const sub of this.notifSubscribers) {
      if (sub.userId === userId && !sub.foreground) return true;
    }
    return false;
  }

  isDeviceForeground(deviceId: string): boolean {
    return [...this.notifSubscribers].some((sub) => sub.deviceId === deviceId && sub.foreground);
  }

  setDeviceForeground(deviceId: string, foreground: boolean): void {
    for (const sub of this.notifSubscribers) {
      if (sub.deviceId === deviceId) sub.foreground = foreground;
    }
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

  private rememberAnchor(id: string, { seq, channel, ownerUserId, agentId }: ReplayAnchor): void {
    // Never retain the superseded transcript payload. Even a single streaming
    // entry or a burst of connections can generate many more IDs than events.
    this.retiredAnchors.set(id, { seq, channel, ownerUserId, agentId });
    if (this.retiredAnchors.size > MAX_RETIRED_ANCHORS) {
      this.retiredAnchors.delete(this.retiredAnchors.keys().next().value!);
    }
  }

  private appendEvent(evt: BufferedEvent): void {
    this.buffer.push(evt);
    if (this.buffer.length <= this.maxBuffer) return;
    const evicted = this.buffer.shift()!;
    // Anchors are inserted in sequence order. Gaps from coalescing are safe,
    // but once a real event after an anchor is evicted, replay is incomplete.
    for (const [id, anchor] of this.retiredAnchors) {
      if (anchor.seq >= evicted.seq) break;
      this.retiredAnchors.delete(id);
    }
  }

  publish(
    channel: string,
    payload: unknown,
    opts: { ownerUserId?: string; agentId?: string } = {},
  ): string {
    // API_CONTRACT §7.2: voice-call-stream is never delivered to devices
    if (channel === 'voice-call-stream') return '';

    const id = bufferedEventId();
    const evt: BufferedEvent = {
      id,
      seq: ++this.currentSeq,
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
      lastEvt.ownerUserId === evt.ownerUserId &&
      lastEvt.agentId === evt.agentId &&
      lastEvt.payload !== null &&
      typeof lastEvt.payload === 'object' &&
      (lastEvt.payload as { type?: unknown }).type === 'updated' &&
      (lastEvt.payload as { agentId?: unknown }).agentId === (payload as { agentId?: unknown }).agentId &&
      (lastEvt.payload as { entry?: { streaming?: unknown } }).entry?.streaming === true &&
      (lastEvt.payload as { entry?: { id?: unknown } }).entry?.id ===
        (payload as { entry?: { id?: unknown } }).entry?.id
    ) {
      this.rememberAnchor(lastEvt.id, lastEvt);
      this.buffer[this.buffer.length - 1] = evt;
    } else {
      this.appendEvent(evt);
    }

    for (const sub of this.subscribers) {
      if (!this.canSeeEvent(sub, evt)) continue;
      const outPayload = this.transformPayloadForSubscriber(sub, channel, payload);
      this.writeSseFrame(sub.res, { id, channel, payload: outPayload });
    }
    return id;
  }

  publishAgentsSnapshot(forUserId?: string): void {
    // Emit a fresh agents snapshot, scoped per subscriber
    const id = bufferedEventId();
    const evt: BufferedEvent = {
      id,
      seq: ++this.currentSeq,
      channel: 'agents',
      payload: { __dynamicAgents: true },
      ownerUserId: forUserId,
      createdAtMs: Date.now(),
    };
    this.appendEvent(evt);

    const frames = new Map<string, string>();
    for (const sub of this.subscribers) {
      if (!this.canSeeEvent(sub, evt)) continue;
      const scope = `${sub.role}:${sub.slimAvatars}:${sub.userId}`;
      let frame = frames.get(scope);
      if (!frame) {
        const payload = this.buildAgentsPayloadForUser(sub.userId, sub.role, sub.slimAvatars);
        frame = serializeFrame({ id, channel: 'agents', payload });
        frames.set(scope, frame);
      }
      this.writeSseFrame(sub.res, frame);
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
    opts?: { backgroundOnly?: boolean },
  ): void {
    const frame =
      `id: ${notification.id}\n` +
      `event: notification\n` +
      `data: ${JSON.stringify(notification)}\n\n`;
    for (const sub of [...this.notifSubscribers]) {
      if (sub.userId === userId) {
        if (opts?.backgroundOnly && sub.foreground) continue;
        if (!this.writeSseFrame(sub.res, frame)) {
          this.dropSubscriber(this.notifSubscribers, sub);
        }
      }
    }
  }

  publishPluginEvent(payload: unknown): void {
    const id = uuid();
    const frame = `id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sub of [...this.pluginSubscribers]) {
      if (!this.writeSseFrame(sub.res, frame)) {
        this.dropSubscriber(this.pluginSubscribers, sub);
      }
    }
  }

  publishNotificationSettingsEvent(userId: string, payload: unknown): void {
    const id = uuid();
    const frame = `id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sub of [...this.notifSettingsSubscribers]) {
      if (sub.userId === userId) {
        if (!this.writeSseFrame(sub.res, frame)) {
          this.dropSubscriber(this.notifSettingsSubscribers, sub);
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
    if (!this.writeSseFrame(res, 'retry: 1000\n\n')) {
      return;
    }

    const sub: EventSubscriber = {
      id: uuid(),
      res,
      userId,
      deviceId,
      role,
      channels,
      slimAvatars,
      timer: undefined as unknown as NodeJS.Timeout,
    };
    const timer = setInterval(() => {
      if (!this.writeSseFrame(res, ':ping\n\n')) {
        this.dropSubscriber(this.subscribers, sub);
      }
    }, this.keepaliveMs);
    sub.timer = timer;
    this.subscribers.add(sub);

    res.on('close', () => {
      clearInterval(timer);
      this.subscribers.delete(sub);
    });

    const after = lastEventId?.trim();
    if (after) {
      const frames = this.replayFrames(sub, after);
      if (frames) {
        for (const frame of frames) {
          if (!this.writeSseFrame(res, frame)) return;
        }
      } else {
        // Unknown, evicted, unauthorized or over budget. Never send a partial replay.
        if (!channels || channels.has('agents')) {
          const payload = this.buildAgentsPayloadForUser(userId, role, slimAvatars);
          if (!this.writeSseFrame(res, { id: uuid(), channel: 'agents', payload })) return;
        }
        if (!channels || channels.has('tray')) {
          const payload = { trays: this.db.listTrays(userId) };
          if (!this.writeSseFrame(res, { id: uuid(), channel: 'tray', payload })) return;
        }
      }
    }

    // A connection marker describes the current cursor. Sending it before
    // replay would let a disconnect skip undelivered frames on the next resume.
    if (!channels || channels.has('box-disk-pressure')) {
      const id = uuid();
      const channel = 'box-disk-pressure';
      this.rememberAnchor(id, { seq: this.currentSeq, channel, ownerUserId: userId });
      this.writeSseFrame(res, { id, channel, payload: null });
    }
  }

  private replayFrames(sub: EventSubscriber, after: string): string[] | null {
    const anchor = this.retiredAnchors.get(after) ?? this.buffer.find((evt) => evt.id === after);
    // A subscriber may narrow its channel list on reconnect. Check ownership
    // of the cursor, then enforce the new filter on every delivered event.
    if (!anchor || !this.canSeeEvent({ ...sub, channels: null }, anchor)) return null;
    const frames: string[] = [];
    let totalBytes = 0;
    for (const evt of this.buffer) {
      if (evt.seq <= anchor.seq || !this.canSeeEvent(sub, evt)) continue;
      if (frames.length >= MAX_REPLAY_EVENTS) return null;
      const payload = this.transformPayloadForSubscriber(sub, evt.channel, evt.payload);
      const frame = serializeFrame({ id: evt.id, channel: evt.channel, payload });
      totalBytes += Buffer.byteLength(frame, 'utf8');
      if (totalBytes > MAX_REPLAY_BYTES) return null;
      frames.push(frame);
    }
    return frames;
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
    if (!this.writeSseFrame(res, 'retry: 1000\n\n')) {
      return;
    }

    if (deviceId && !foreground) {
      for (const existing of this.notifSubscribers) {
        if (existing.deviceId === deviceId && existing.foreground) {
          existing.foreground = false;
        }
      }
    }

    const sub: NotificationSubscriber = {
      id: uuid(),
      res,
      userId,
      deviceId,
      foreground,
      timer: undefined as unknown as NodeJS.Timeout,
    };
    const timer = setInterval(() => {
      if (!this.writeSseFrame(res, ': heartbeat\n\n')) {
        this.dropSubscriber(this.notifSubscribers, sub);
      }
    }, this.keepaliveMs);
    sub.timer = timer;
    this.notifSubscribers.add(sub);

    res.on('close', () => {
      clearInterval(timer);
      this.notifSubscribers.delete(sub);
    });

    if (lastEventId && lastEventId.trim().length > 0) {
      const target = this.db.db
        .prepare('SELECT rowid, created_at_ms FROM notifications WHERE id = ? AND user_id = ?')
        .get(lastEventId.trim(), userId) as { rowid: number; created_at_ms: number } | undefined;
      let missed: Record<string, unknown>[] = [];
      if (target) {
        missed = this.db.db
          .prepare(
            `SELECT id, type, agent_id, title, body, created_at_iso, deep_link
             FROM notifications
             WHERE user_id = ? AND (created_at_ms > ? OR (created_at_ms = ? AND rowid > ?))
             ORDER BY created_at_ms ASC, rowid ASC
             LIMIT 100`,
          )
          .all(userId, target.created_at_ms, target.created_at_ms, target.rowid) as Record<string, unknown>[];
      } else {
        const cleared = this.db.getJsonScope<{ clearedAtMs?: number }>(`notifications-cleared:${userId}`, {});
        const clearedAtMs = typeof cleared?.clearedAtMs === 'number' && Number.isFinite(cleared.clearedAtMs)
          ? cleared.clearedAtMs
          : 0;
        if (clearedAtMs > 0) {
          missed = this.db.db
            .prepare(
              `SELECT id, type, agent_id, title, body, created_at_iso, deep_link
               FROM notifications
               WHERE user_id = ? AND created_at_ms >= ?
               ORDER BY created_at_ms ASC, rowid ASC
               LIMIT 100`,
            )
            .all(userId, clearedAtMs) as Record<string, unknown>[];
        }
      }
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
        if (!this.writeSseFrame(res, `id: ${notif.id}\nevent: notification\ndata: ${JSON.stringify(notif)}\n\n`)) {
          this.dropSubscriber(this.notifSubscribers, sub);
          return;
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
    if (!this.writeSseFrame(res, 'retry: 1000\n\n')) {
      return;
    }
    if (initialPayload !== undefined) {
      if (!this.writeSseFrame(res, `id: ${uuid()}\ndata: ${JSON.stringify(initialPayload)}\n\n`)) {
        return;
      }
    }
    const set = kind === 'plugins' ? this.pluginSubscribers : this.notifSettingsSubscribers;
    const sub: SimpleSseSubscriber = {
      id: uuid(),
      res,
      userId,
      timer: undefined as unknown as NodeJS.Timeout,
    };
    const timer = setInterval(() => {
      if (!this.writeSseFrame(res, ':ping\n\n')) {
        this.dropSubscriber(set, sub);
      }
    }, this.keepaliveMs);
    sub.timer = timer;
    set.add(sub);
    res.on('close', () => {
      clearInterval(timer);
      set.delete(sub);
    });
  }

  private canSeeEvent(sub: EventSubscriber, evt: ReplayAnchor & { payload?: unknown }): boolean {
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

  private dropSubscriber<T extends { res: ServerResponse; timer: NodeJS.Timeout }>(set: Set<T>, sub: T): void {
    clearInterval(sub.timer);
    set.delete(sub);
  }

  private writeSseFrame(res: ServerResponse, frame: SseFrame | string): boolean {
    try {
      if (res.writableEnded || res.destroyed) return false;
      if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        res.destroy();
        return false;
      }
      res.write(typeof frame === 'string' ? frame : serializeFrame(frame));
      return true;
    } catch {
      // Closed or broken socket: destroy once so timers/listeners tear down cleanly.
      try {
        if (!res.destroyed) res.destroy();
      } catch {
        // ignore
      }
      return false;
    }
  }
}
