import type { ServerResponse } from 'node:http';
import type { HostDatabase, UserRole } from '../storage/db.js';
import { sendJson } from '../util/http.js';
import { uuid } from '../util/ids.js';

const MAX_SSE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const MAX_REPLAY_EVENTS = 150;
const MAX_REPLAY_BYTES = 512 * 1024;
const MAX_RETIRED_ANCHORS = 4096;
export const MAX_SSE_STREAMS_PER_USER = 64;
export const MAX_SSE_STREAMS_GLOBAL = 1024;

const busByDb = new WeakMap<object, EventBus>();

export function getEventBusForDb(db: HostDatabase): EventBus | undefined {
  return busByDb.get(db);
}

export interface BufferedEvent {
  id: string;
  seq: number;
  channel: string;
  payload: unknown;
  /** Personal events are owner-scoped even for admins. */
  ownerUserId?: string;
  /** Optional agentId for per-user agent visibility checks. */
  agentId?: string;
  /** Admin-only events are restricted to subscribers with role === 'admin'. */
  adminOnly?: boolean;
  /** Explicitly public/shared events on fail-closed channels (e.g. shared connector catalog). */
  public?: boolean;
  createdAtMs: number;
}

type ReplayAnchor = Pick<BufferedEvent, 'seq' | 'channel' | 'ownerUserId' | 'agentId' | 'adminOnly' | 'public'>;
type SseFrame = Pick<BufferedEvent, 'id' | 'channel' | 'payload'>;

function bufferedEventId(): string {
  // Node can return UUIDs as trees of concatenated strings. Flatten the ASCII
  // once for long-lived replay events and anchors, keeping the exact wire ID.
  return Buffer.from(uuid(), 'ascii').toString('ascii');
}

function serializeFrame({ id, channel, payload }: SseFrame): string {
  return `id: ${id}\ndata: ${JSON.stringify({ channel, payload })}\n\n`;
}

function bindCloseOnce(res: ServerResponse, cb: () => void): void {
  const maybeOnce = (res as unknown as { once?: (event: string, listener: () => void) => unknown }).once;
  if (typeof maybeOnce === 'function') {
    maybeOnce.call(res, 'close', cb);
    return;
  }
  let fired = false;
  res.on('close', () => {
    if (fired) return;
    fired = true;
    cb();
  });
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
  role: UserRole;
  deviceId: string | null;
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
  private readonly maxStreamsPerUser: number;
  private readonly maxStreamsGlobal: number;

  constructor(
    private readonly db: HostDatabase,
    opts: { keepaliveMs?: number; maxStreamsPerUser?: number; maxStreamsGlobal?: number } = {},
  ) {
    this.keepaliveMs = opts.keepaliveMs ?? 15_000;
    this.maxStreamsPerUser = Math.max(1, Math.floor(opts.maxStreamsPerUser ?? MAX_SSE_STREAMS_PER_USER));
    this.maxStreamsGlobal = Math.max(1, Math.floor(opts.maxStreamsGlobal ?? MAX_SSE_STREAMS_GLOBAL));
    if (db && typeof db === 'object') {
      busByDb.set(db, this);
    }
  }

  private closeMatchingSubscribers<T extends { res: ServerResponse; timer: NodeJS.Timeout }>(
    set: Set<T>,
    predicate: (sub: T) => boolean,
  ): void {
    for (const sub of [...set]) {
      if (!predicate(sub)) continue;
      clearInterval(sub.timer);
      set.delete(sub);
      try {
        sub.res.end();
      } catch {
        // ignore
      }
    }
  }

  private pruneDeadSubscribers<T extends { res: ServerResponse; timer: NodeJS.Timeout }>(set: Set<T>): void {
    for (const sub of [...set]) {
      if (sub.res.destroyed || sub.res.writableEnded) {
        this.dropSubscriber(set, sub);
      }
    }
  }

  private canAcceptStream(res: ServerResponse, userId: string): boolean {
    if (res.destroyed || res.writableEnded) return false;
    this.pruneDeadSubscribers(this.subscribers);
    this.pruneDeadSubscribers(this.notifSubscribers);
    this.pruneDeadSubscribers(this.pluginSubscribers);
    this.pruneDeadSubscribers(this.notifSettingsSubscribers);

    const total =
      this.subscribers.size +
      this.notifSubscribers.size +
      this.pluginSubscribers.size +
      this.notifSettingsSubscribers.size;
    if (total >= this.maxStreamsGlobal) {
      sendJson(res, 429, { error: 'too many concurrent SSE streams' });
      return false;
    }

    let userStreams = 0;
    for (const sub of this.subscribers) if (sub.userId === userId) userStreams += 1;
    for (const sub of this.notifSubscribers) if (sub.userId === userId) userStreams += 1;
    for (const sub of this.pluginSubscribers) if (sub.userId === userId) userStreams += 1;
    for (const sub of this.notifSettingsSubscribers) if (sub.userId === userId) userStreams += 1;

    if (userStreams >= this.maxStreamsPerUser) {
      sendJson(res, 429, { error: `too many concurrent SSE streams for user (max ${this.maxStreamsPerUser})` });
      return false;
    }
    return true;
  }

  closeAll(): void {
    this.closeMatchingSubscribers(this.subscribers, () => true);
    this.closeMatchingSubscribers(this.notifSubscribers, () => true);
    this.closeMatchingSubscribers(this.pluginSubscribers, () => true);
    this.closeMatchingSubscribers(this.notifSettingsSubscribers, () => true);
  }

  disconnectUser(userId: string): void {
    this.closeMatchingSubscribers(this.subscribers, (sub) => sub.userId === userId);
    this.closeMatchingSubscribers(this.notifSubscribers, (sub) => sub.userId === userId);
    this.closeMatchingSubscribers(this.pluginSubscribers, (sub) => sub.userId === userId);
    this.closeMatchingSubscribers(this.notifSettingsSubscribers, (sub) => sub.userId === userId);
  }

  disconnectDevice(deviceId: string): void {
    if (!deviceId) return;
    this.closeMatchingSubscribers(this.subscribers, (sub) => sub.deviceId === deviceId);
    this.closeMatchingSubscribers(this.notifSubscribers, (sub) => sub.deviceId === deviceId);
    this.closeMatchingSubscribers(this.pluginSubscribers, (sub) => sub.deviceId === deviceId);
    this.closeMatchingSubscribers(this.notifSettingsSubscribers, (sub) => sub.deviceId === deviceId);
  }

  disconnectOtherUserDevices(userId: string, keepDeviceId: string | null): void {
    if (!keepDeviceId) {
      this.disconnectUser(userId);
      return;
    }
    this.closeMatchingSubscribers(this.subscribers, (sub) => sub.userId === userId && sub.deviceId !== keepDeviceId);
    this.closeMatchingSubscribers(this.notifSubscribers, (sub) => sub.userId === userId && sub.deviceId !== keepDeviceId);
    this.closeMatchingSubscribers(
      this.pluginSubscribers,
      (sub) => sub.userId === userId && sub.deviceId !== null && sub.deviceId !== keepDeviceId,
    );
    this.closeMatchingSubscribers(
      this.notifSettingsSubscribers,
      (sub) => sub.userId === userId && sub.deviceId !== null && sub.deviceId !== keepDeviceId,
    );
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

  private rememberAnchor(id: string, { seq, channel, ownerUserId, agentId, adminOnly, public: isPublic }: ReplayAnchor): void {
    // Never retain the superseded transcript payload. Even a single streaming
    // entry or a burst of connections can generate many more IDs than events.
    this.retiredAnchors.set(id, { seq, channel, ownerUserId, agentId, adminOnly, public: isPublic });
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
    opts: { ownerUserId?: string; agentId?: string; adminOnly?: boolean; public?: boolean } = {},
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
      adminOnly: opts.adminOnly,
      public: opts.public,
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

    if (this.subscribers.size === 0) return id;

    let agentOwnerLookupDone = false;
    let cachedAgentOwner: string | null = null;
    const resolveAgentOwner = (agentId: string): string | null => {
      if (!agentOwnerLookupDone) {
        agentOwnerLookupDone = true;
        cachedAgentOwner = this.db.getAgentRecord(agentId)?.ownerUserId ?? null;
      }
      return cachedAgentOwner;
    };

    const pObj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const isDynamicAgents = channel === 'agents' && pObj !== null && Boolean(pObj.__dynamicAgents);
    const needsUserScope =
      pObj !== null &&
      !isDynamicAgents &&
      ((channel === 'model-config' && typeof pObj.changedAgentId === 'string') ||
        (channel === 'host-settings' &&
          (Array.isArray(pObj.pinnedAgentIds) || Array.isArray(pObj.sidebarSections))) ||
        (channel !== 'host-settings' && Array.isArray(pObj.namedBots)));
    const needsSlimKey =
      pObj !== null &&
      !isDynamicAgents &&
      ((channel === 'agents' && Array.isArray(pObj.agents)) ||
        (channel === 'agent-upserted' && pObj.agent !== null && typeof pObj.agent === 'object'));

    let sharedFrame: string | undefined;
    const scopedFrames = isDynamicAgents || needsUserScope || needsSlimKey ? new Map<string, string>() : null;

    for (const sub of this.subscribers) {
      if (!this.canSeeEvent(sub, evt, resolveAgentOwner)) continue;
      let frame: string;
      if (!scopedFrames) {
        if (sharedFrame === undefined) {
          sharedFrame = serializeFrame({ id, channel, payload });
        }
        frame = sharedFrame;
      } else {
        const key = isDynamicAgents
          ? `${sub.role}:${sub.slimAvatars}:${sub.userId}`
          : `${needsUserScope ? sub.userId : ''}:${needsSlimKey ? (sub.slimAvatars ? 1 : 0) : ''}`;
        let cached = scopedFrames.get(key);
        if (cached === undefined) {
          const outPayload = this.transformPayloadForSubscriber(sub, channel, payload);
          cached = serializeFrame({ id, channel, payload: outPayload });
          scopedFrames.set(key, cached);
        }
        frame = cached;
      }
      if (!this.writeSseFrame(sub.res, frame)) {
        this.dropSubscriber(this.subscribers, sub);
      }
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
      if (!this.writeSseFrame(sub.res, frame)) {
        this.dropSubscriber(this.subscribers, sub);
      }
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

  publishPluginEvent(
    payload: unknown,
    opts?: { ownerUserId?: string; adminOnly?: boolean; public?: boolean },
  ): void {
    const id = uuid();
    const frame = `id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`;
    const isConnectorsUpdated =
      payload !== null &&
      typeof payload === 'object' &&
      (payload as { type?: unknown }).type === 'connectors-updated';
    for (const sub of [...this.pluginSubscribers]) {
      if (opts?.adminOnly && sub.role !== 'admin') continue;
      if (opts?.ownerUserId && sub.userId !== opts.ownerUserId) continue;
      if (isConnectorsUpdated && !opts?.ownerUserId && !opts?.adminOnly && !opts?.public) continue;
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
  }): boolean {
    const { res, userId, deviceId = null, role, channelsQuery, lastEventId, slimAvatars } = params;
    if (!this.canAcceptStream(res, userId)) {
      return false;
    }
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
      return false;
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
    timer.unref?.();
    sub.timer = timer;
    this.subscribers.add(sub);

    bindCloseOnce(res, () => {
      clearInterval(timer);
      this.subscribers.delete(sub);
    });

    const after = lastEventId?.trim();
    if (after) {
      const frames = this.replayFrames(sub, after);
      if (frames) {
        for (const frame of frames) {
          if (!this.writeSseFrame(res, frame)) {
            this.dropSubscriber(this.subscribers, sub);
            return false;
          }
        }
      } else {
        // Unknown, evicted, unauthorized or over budget. Never send a partial replay.
        if (!channels || channels.has('agents')) {
          const payload = this.buildAgentsPayloadForUser(userId, role, slimAvatars);
          if (!this.writeSseFrame(res, { id: uuid(), channel: 'agents', payload })) {
            this.dropSubscriber(this.subscribers, sub);
            return false;
          }
        }
        if (!channels || channels.has('tray')) {
          const payload = { trays: this.db.listTrays(userId) };
          if (!this.writeSseFrame(res, { id: uuid(), channel: 'tray', payload })) {
            this.dropSubscriber(this.subscribers, sub);
            return false;
          }
        }
      }
    }

    // A connection marker describes the current cursor. Sending it before
    // replay would let a disconnect skip undelivered frames on the next resume.
    if (!channels || channels.has('box-disk-pressure')) {
      const id = uuid();
      const channel = 'box-disk-pressure';
      this.rememberAnchor(id, { seq: this.currentSeq, channel, ownerUserId: userId });
      if (!this.writeSseFrame(res, { id, channel, payload: null })) {
        this.dropSubscriber(this.subscribers, sub);
        return false;
      }
    }
    return true;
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
  }): boolean {
    const { res, userId, deviceId, foreground, lastEventId } = params;
    if (!this.canAcceptStream(res, userId)) {
      return false;
    }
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
      return false;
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
    timer.unref?.();
    sub.timer = timer;
    this.notifSubscribers.add(sub);

    bindCloseOnce(res, () => {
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
          return false;
        }
      }
    }
    return true;
  }

  subscribeSimpleStream(
    kind: 'plugins' | 'notification-settings',
    res: ServerResponse,
    userId: string,
    initialPayload?: unknown,
    deviceId: string | null = null,
    role?: UserRole,
  ): boolean {
    if (!this.canAcceptStream(res, userId)) {
      return false;
    }
    const resolvedRole: UserRole =
      role === 'admin' || role === 'member'
        ? role
        : (typeof (this.db as { getUserById?: (id: string) => { role?: UserRole } | undefined }).getUserById === 'function'
            ? this.db.getUserById(userId)?.role
            : undefined) ?? 'member';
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
      return false;
    }
    if (initialPayload !== undefined) {
      if (!this.writeSseFrame(res, `id: ${uuid()}\ndata: ${JSON.stringify(initialPayload)}\n\n`)) {
        return false;
      }
    }
    const set = kind === 'plugins' ? this.pluginSubscribers : this.notifSettingsSubscribers;
    const sub: SimpleSseSubscriber = {
      id: uuid(),
      res,
      userId,
      role: resolvedRole,
      deviceId,
      timer: undefined as unknown as NodeJS.Timeout,
    };
    const timer = setInterval(() => {
      if (!this.writeSseFrame(res, ':ping\n\n')) {
        this.dropSubscriber(set, sub);
      }
    }, this.keepaliveMs);
    timer.unref?.();
    sub.timer = timer;
    set.add(sub);
    bindCloseOnce(res, () => {
      clearInterval(timer);
      set.delete(sub);
    });
    return true;
  }

  private canSeeEvent(
    sub: EventSubscriber,
    evt: ReplayAnchor & { payload?: unknown },
    resolveAgentOwner?: (agentId: string) => string | null,
  ): boolean {
    if (sub.channels && !sub.channels.has(evt.channel)) return false;
    if (evt.adminOnly && sub.role !== 'admin') return false;
    // Fail-closed operational channels: box-updating is strictly admin-only;
    // other operational channels are admin-only unless explicitly owned by subscriber.
    if (evt.channel === 'box-updating') {
      return sub.role === 'admin';
    }
    if (evt.channel === 'forever-box' || evt.channel === 'desktop-update-command' || evt.channel === 'desktop-update-status') {
      if (evt.ownerUserId) return evt.ownerUserId === sub.userId;
      return sub.role === 'admin';
    }
    // Personal-scope enforcement: even admin daily app receives ONLY their own user/agent events
    if (evt.ownerUserId && evt.ownerUserId !== sub.userId) {
      return false;
    }
    if (evt.agentId) {
      const ownerUserId = resolveAgentOwner
        ? resolveAgentOwner(evt.agentId)
        : (this.db.getAgentRecord(evt.agentId)?.ownerUserId ?? null);
      // Fail-closed: if agent was deleted or belongs to another user, do not leak event
      if (ownerUserId === null || ownerUserId !== sub.userId) {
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
      (evt.channel === 'connectors' || evt.channel === 'skills-review') &&
      !evt.ownerUserId &&
      !evt.agentId &&
      !evt.adminOnly
    ) {
      return evt.public === true;
    }
    if (
      (evt.channel === 'host-settings' || evt.channel === 'profile' || evt.channel === 'activity-inbox' || evt.channel === 'automations' || evt.channel === 'connectors' || evt.channel === 'skills-review') &&
      !evt.ownerUserId &&
      !evt.agentId &&
      !evt.adminOnly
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
