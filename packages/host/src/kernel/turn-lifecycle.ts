import { uuid } from '../util/ids.js';

export type TurnPhase = 'QUEUED' | 'RUNNING' | 'WAITING_TOOL' | 'CANCELLING' | 'CANCELLED' | 'COMPLETED';

/** The turn ID is also the generation token. Never reuse a controller across queued turns. */
export class TurnGeneration {
  readonly id = `turn-${uuid().slice(0, 12)}`;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private phase: TurnPhase = 'QUEUED';
  private toolBatches = 0;
  private discardSteers = false;
  private seal?: (discard: boolean) => void;
  private readonly steeredIds: string[] = [];

  constructor(private readonly onQueuedCancel: () => void, readonly queueKey?: string) {}

  get state(): TurnPhase { return this.phase; }

  get steeringDiscarded(): boolean { return this.discardSteers; }

  get steeredEntryIds(): readonly string[] { return this.steeredIds; }

  recordSteeredEntryId(entryId: string): void {
    if (entryId && !this.steeredIds.includes(entryId)) {
      this.steeredIds.push(entryId);
    }
  }

  start(): boolean {
    if (this.phase !== 'QUEUED') return false;
    this.phase = 'RUNNING';
    return true;
  }

  /** A late continuation cannot commit after cancellation or terminal settlement. */
  assertLive(): void {
    if (this.phase !== 'RUNNING' && this.phase !== 'WAITING_TOOL') {
      throw this.signal.reason ?? new DOMException('Turn no longer owns this conversation', 'AbortError');
    }
  }

  setSteeringSeal(seal: (discard: boolean) => void): void {
    this.assertLive();
    this.seal = seal;
  }

  cancel(discardSteers = false): void {
    if (this.phase === 'QUEUED') {
      this.phase = 'CANCELLED';
      this.onQueuedCancel();
      return;
    }
    if (this.phase !== 'RUNNING' && this.phase !== 'WAITING_TOOL') return;
    this.phase = 'CANCELLING';
    this.discardSteers = discardSteers;
    // Abort listeners may synchronously submit a new prompt. Close the old inbox first.
    try {
      this.seal?.(discardSteers);
    } finally {
      this.seal = undefined;
      this.controller.abort();
    }
  }

  finish(): void {
    this.seal = undefined;
    if (this.phase === 'CANCELLING') this.phase = 'CANCELLED';
    else if (this.phase !== 'CANCELLED') this.phase = 'COMPLETED';
  }

  /** Group speakers can have overlapping batches within one generation. */
  async waitForTools<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
    this.assertLive();
    signal.throwIfAborted();
    this.toolBatches++;
    this.phase = 'WAITING_TOOL';
    try {
      return await untilAborted(signal, start());
    } finally {
      if (--this.toolBatches === 0 && this.phase === 'WAITING_TOOL') this.phase = 'RUNNING';
    }
  }
}

/** Release the FIFO even for a non-cooperative provider. The underlying journal
 * still settles independently and callers must fence late writes at their source. */
function untilAborted<T>(signal: AbortSignal, operation: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const cleanup = () => signal.removeEventListener('abort', abort);
    operation.then((value) => { cleanup(); resolve(value); }, (err) => { cleanup(); reject(err); });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** One FIFO per conversation. An interrupt cancels a snapshot of existing work,
 * including queued admissions. Transfers and subsequent submissions get fresh IDs. */
export class TurnLifecycle {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, Set<TurnGeneration>>();
  private readonly active = new Map<string, TurnGeneration>();

  constructor(private readonly onIdle?: () => void) {}

  busyIds() { return this.tails.keys(); }

  sizes() {
    return { queues: this.tails.size, waitingTurns: this.waiting.size, activeTurns: this.active.size };
  }

  current(id: string) { return this.active.get(id); }
  queued(id: string) { return this.waiting.get(id)?.size ?? 0; }
  busy(id: string) { return this.tails.has(id); }

  enqueue(id: string, run: (turn: TurnGeneration) => Promise<void>, onQueuedCancel: () => void, queueKey?: string): Promise<void> {
    const turn = new TurnGeneration(onQueuedCancel, queueKey);
    const waiting = this.waiting.get(id) ?? new Set<TurnGeneration>();
    waiting.add(turn);
    this.waiting.set(id, waiting);
    const previous = this.tails.get(id) ?? Promise.resolve();
    const work = previous.then(async () => {
      waiting.delete(turn);
      if (!waiting.size && this.waiting.get(id) === waiting) this.waiting.delete(id);
      if (!turn.start()) return;
      this.active.set(id, turn);
      try {
        await run(turn);
      } finally {
        turn.finish();
        if (this.active.get(id) === turn) this.active.delete(id);
      }
    });
    // Only the queue tail recovers from a failure. Awaiting callers (e.g. an
    // approval RPC) still receive the actual outcome of their own work.
    const next = work.catch((err) => {
      console.error(`[rokbot-host] queued turn failed for agent ${id}:`, err instanceof Error ? err.message : err);
    }).finally(() => {
      if (this.tails.get(id) === next) {
        this.tails.delete(id);
        this.onIdle?.();
      }
    });
    this.tails.set(id, next);
    return work;
  }

  /** Withdraw only a queued notice. Preserve the active generation and every other admission. */
  cancelQueued(id: string, queueKey: string): void {
    const waiting = this.waiting.get(id);
    if (!waiting) return;
    for (const turn of waiting) {
      if (turn.queueKey !== queueKey) continue;
      waiting.delete(turn);
      if (!waiting.size) this.waiting.delete(id);
      turn.cancel();
      return;
    }
  }

  interrupt(id: string, discardSteers = false): void {
    const queued = this.waiting.get(id);
    this.waiting.delete(id);
    for (const turn of queued ?? []) turn.cancel();
    this.active.get(id)?.cancel(discardSteers);
  }

  shutdown(): Promise<unknown> {
    for (const turn of this.active.values()) turn.cancel();
    return Promise.allSettled([...this.tails.values()]);
  }

  async drain(id: string): Promise<void> {
    while (this.tails.has(id)) await this.tails.get(id);
  }
}
