import {
  APNS_LIVE_ACTIVITY_MAX_BYTES,
  type LiveActivitySnapshot,
} from '@rokbot/protocol';

export type LiveActivityEventType = 'start' | 'update' | 'end';

export interface LiveActivityApnsPayloadOptions {
  event: LiveActivityEventType;
  snapshot: LiveActivitySnapshot;
  nowSec?: number;
  attributesType?: string;
  alertTitle?: string;
  alertBody?: string;
  dismissalDateSec?: number;
}

/**
 * Compact APNs `liveactivity` payload adhering to Apple's 4096-byte budget and
 * ActivityKit JSON schema for start / update / end transitions.
 */
export function buildApnsLiveActivityPayload(opts: LiveActivityApnsPayloadOptions): {
  aps: Record<string, unknown>;
} {
  const nowSec = Math.floor(opts.nowSec ?? Date.now() / 1000);
  const s = opts.snapshot;

  const contentState: Record<string, unknown> = {
    kind: s.kind,
    phase: s.phase,
    shortText: s.shortText,
    headline: s.headline,
    startedAtMs: s.startedAtMs,
    updatedAtMs: s.updatedAtMs,
    deepLink: s.deepLink,
  };
  if (s.caption) contentState.caption = s.caption.slice(0, 180);
  if (s.progress) contentState.progress = s.progress;
  if (s.runningWorkers && s.runningWorkers > 0) contentState.runningWorkers = s.runningWorkers;
  if (s.lane) contentState.lane = s.lane;
  if (s.badgeLabel) contentState.badgeLabel = s.badgeLabel.slice(0, 40);
  if (s.workerModel) contentState.workerModel = s.workerModel.slice(0, 80);
  if (typeof s.canSkipStep === 'boolean') contentState.canSkipStep = s.canSkipStep;
  if (s.pendingApproval) {
    contentState.pendingApproval = {
      entryId: s.pendingApproval.entryId,
      toolName: s.pendingApproval.toolName,
      summary: s.pendingApproval.summary.slice(0, 120),
    };
  }

  const aps: Record<string, unknown> = {
    timestamp: nowSec,
    event: opts.event,
    'content-state': contentState,
  };

  if (opts.event === 'start') {
    aps['attributes-type'] = opts.attributesType ?? 'RokBotActivityAttributes';
    aps.attributes = {
      activityId: s.activityId,
      agentId: s.agentId,
      agentName: s.agentName,
      ...(s.avatarShape ? { avatarShape: s.avatarShape } : {}),
      ...(s.avatarColor ? { avatarColor: s.avatarColor } : {}),
    };
  }

  if (opts.event === 'end') {
    const dismissSec =
      typeof opts.dismissalDateSec === 'number'
        ? Math.floor(opts.dismissalDateSec)
        : nowSec + Math.max(0, s.dismissAfterSec ?? 0);
    aps['dismissal-date'] = dismissSec;
  }

  if (opts.alertTitle || opts.alertBody) {
    aps.alert = {
      ...(opts.alertTitle ? { title: opts.alertTitle } : {}),
      ...(opts.alertBody ? { body: opts.alertBody } : {}),
    };
  }

  let encoded = JSON.stringify({ aps });
  if (Buffer.byteLength(encoded, 'utf8') > APNS_LIVE_ACTIVITY_MAX_BYTES) {
    delete contentState.caption;
    if (typeof contentState.headline === 'string') {
      contentState.headline = contentState.headline.slice(0, 80);
    }
    if (contentState.pendingApproval && typeof contentState.pendingApproval === 'object') {
      (contentState.pendingApproval as Record<string, unknown>).summary = '';
    }
    encoded = JSON.stringify({ aps });
    if (Buffer.byteLength(encoded, 'utf8') > APNS_LIVE_ACTIVITY_MAX_BYTES) {
      throw new Error(`Live Activity APNs payload exceeds ${APNS_LIVE_ACTIVITY_MAX_BYTES} bytes`);
    }
  }

  return { aps };
}

/**
 * Per-activity push throttler so routine progress ticks don't spam APNs or OEM
 * live notification channels, while urgent phase transitions flush immediately.
 */
export class LiveActivityThrottler {
  private readonly lastSentAtMs = new Map<string, number>();
  private readonly lastPhase = new Map<string, string>();

  constructor(
    private readonly minIntervalMs = 2500,
    private readonly maxEntries = 512,
    private readonly entryTtlMs = 6 * 60 * 60_000,
  ) {}

  shouldSend(snapshot: LiveActivitySnapshot, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    const urgent =
      snapshot.phase === 'waiting_approval' ||
      snapshot.phase === 'done' ||
      snapshot.phase === 'error';
    const prevTime = this.lastSentAtMs.get(snapshot.activityId);
    const prevPhase = this.lastPhase.get(snapshot.activityId);

    if (prevTime === undefined || urgent || prevPhase !== snapshot.phase) {
      this.record(snapshot, nowMs);
      return true;
    }
    if (nowMs - prevTime >= this.minIntervalMs) {
      this.record(snapshot, nowMs);
      return true;
    }
    return false;
  }

  clear(activityId: string): void {
    this.lastSentAtMs.delete(activityId);
    this.lastPhase.delete(activityId);
  }

  get size(): number {
    return this.lastSentAtMs.size;
  }

  private prune(nowMs: number): void {
    if (this.entryTtlMs > 0) {
      for (const [id, ts] of this.lastSentAtMs) {
        if (nowMs - ts > this.entryTtlMs) {
          this.lastSentAtMs.delete(id);
          this.lastPhase.delete(id);
        }
      }
    }
    while (this.maxEntries > 0 && this.lastSentAtMs.size > this.maxEntries) {
      const oldest = this.lastSentAtMs.keys().next().value;
      if (oldest === undefined) break;
      this.lastSentAtMs.delete(oldest);
      this.lastPhase.delete(oldest);
    }
  }

  private record(snapshot: LiveActivitySnapshot, nowMs: number): void {
    // Refresh insertion order for LRU eviction.
    this.lastSentAtMs.delete(snapshot.activityId);
    this.lastPhase.delete(snapshot.activityId);
    this.lastSentAtMs.set(snapshot.activityId, nowMs);
    this.lastPhase.set(snapshot.activityId, snapshot.phase);
    this.prune(nowMs);
  }
}
