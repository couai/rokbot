export interface CoalescedStreamEnvelope<TEvent extends { channel?: string; payload?: unknown } = { channel?: string; payload?: unknown }> {
  stream: string;
  event: TEvent;
}

/**
 * Coalesces high-frequency SSE `transcript` (`updated`) and `reasoning` frames per `(agentId, entryId)`
 * over a short window (default 16ms) while strictly preserving ordering by flushing pending frames
 * immediately before any non-coalesced event (e.g. `appended`, `turn-ended`, `snapshot`, `agents`).
 */
export class StreamEventCoalescer {
  private readonly flushMs: number;
  private readonly emit: (item: CoalescedStreamEnvelope) => void;
  private queue: CoalescedStreamEnvelope[] = [];
  private indexByKey = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(emit: (item: CoalescedStreamEnvelope) => void, flushMs = 16) {
    this.emit = emit;
    this.flushMs = flushMs;
  }

  enqueue(item: CoalescedStreamEnvelope): void {
    const ch = item.event?.channel;
    const payload =
      item.event?.payload && typeof item.event.payload === 'object'
        ? (item.event.payload as Record<string, unknown>)
        : null;

    if (ch === 'transcript' && payload && payload.type === 'updated') {
      const agentId = typeof payload.agentId === 'string' ? payload.agentId : '';
      const entryObj =
        payload.entry && typeof payload.entry === 'object'
          ? (payload.entry as Record<string, unknown>)
          : null;
      const entryId = typeof entryObj?.id === 'string' ? entryObj.id : '';
      if (agentId && entryId) {
        const key = `t:${item.stream}:${agentId}:${entryId}`;
        const existingIdx = this.indexByKey.get(key);
        if (existingIdx !== undefined) {
          this.queue[existingIdx] = item;
          return;
        }
        this.indexByKey.set(key, this.queue.length);
        this.queue.push(item);
        this.schedule();
        return;
      }
    }

    if (ch === 'reasoning' && payload) {
      const agentId = typeof payload.agentId === 'string' ? payload.agentId : '';
      const entryId = typeof payload.entryId === 'string' ? payload.entryId : '';
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (agentId && entryId) {
        const key = `r:${item.stream}:${agentId}:${entryId}`;
        const existingIdx = this.indexByKey.get(key);
        if (existingIdx !== undefined) {
          const prev = this.queue[existingIdx]!;
          const prevPayload =
            prev.event.payload && typeof prev.event.payload === 'object'
              ? (prev.event.payload as Record<string, unknown>)
              : {};
          const prevDelta = typeof prevPayload.delta === 'string' ? prevPayload.delta : '';
          this.queue[existingIdx] = {
            ...item,
            event: {
              ...item.event,
              payload: {
                ...prevPayload,
                ...payload,
                delta: prevDelta + delta,
              },
            },
          };
          return;
        }
        this.indexByKey.set(key, this.queue.length);
        this.queue.push(item);
        this.schedule();
        return;
      }
    }

    // Preserve strict ordering: flush any buffered coalesced updates before emitting barrier event.
    if (this.queue.length > 0) {
      this.flush();
    }
    this.emit(item);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.flush();
    }, this.flushMs);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const items = this.queue;
    this.queue = [];
    this.indexByKey.clear();
    for (const item of items) {
      this.emit(item);
    }
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue = [];
    this.indexByKey.clear();
  }
}

export function buildTrayStateSignature(state: {
  status: string;
  detail?: string;
  updateAvailable?: boolean;
  updateReadyToInstall?: boolean;
  badgeCount?: number;
  language?: string;
  isAdmin?: boolean;
  desktopMountVisible?: boolean;
  spotlightShortcut?: string;
  cuaEmergencyStopShortcut?: string;
  attentionBots?: ReadonlyArray<{ id: string; label?: string; detail?: string; reason?: string }>;
}): string {
  const bots = state.attentionBots
    ? state.attentionBots.map((b) => `${b.id}:${b.label ?? ''}:${b.detail ?? ''}:${b.reason ?? ''}`).join('|')
    : '';
  return [
    state.status,
    state.detail ?? '',
    state.updateAvailable ? '1' : '0',
    state.updateReadyToInstall ? '1' : '0',
    String(state.badgeCount ?? 0),
    state.language ?? '',
    state.isAdmin ? '1' : '0',
    state.desktopMountVisible ? '1' : '0',
    state.spotlightShortcut ?? '',
    state.cuaEmergencyStopShortcut ?? '',
    bots,
  ].join('\x1f');
}
