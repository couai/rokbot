import { uuid } from '../util/ids.js';

export type TurnPhase = 'QUEUED' | 'RUNNING' | 'WAITING_TOOL' | 'SETTLING' | 'CANCELLING' | 'CANCELLED' | 'COMPLETED';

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

  /** End the model/tool loop while keeping `signal` abortable during post-turn compaction. */
  beginSettling(): void {
    this.seal = undefined;
    if (this.phase === 'RUNNING' || this.phase === 'WAITING_TOOL') {
      this.phase = 'SETTLING';
    }
  }

  cancel(discardSteers = false): void {
    if (this.phase === 'QUEUED') {
      this.phase = 'CANCELLED';
      this.onQueuedCancel();
      return;
    }
    if (this.phase !== 'RUNNING' && this.phase !== 'WAITING_TOOL' && this.phase !== 'SETTLING') return;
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

export type TurnPriority = 'user' | 'background';
export type TurnIdleListener = (convId: string) => void;

interface QueuedTurn {
  turn: TurnGeneration;
  priority: TurnPriority;
  start: () => void;
}

/** One FIFO-per-priority queue per conversation. User turns preempt queued background turns
 * while preserving strict FIFO within each priority lane. */
export class TurnLifecycle {
  private readonly queues = new Map<string, QueuedTurn[]>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly resolveTails = new Map<string, () => void>();
  private readonly waiting = new Map<string, Set<TurnGeneration>>();
  private readonly active = new Map<string, TurnGeneration>();
  private readonly idleListeners = new Set<TurnIdleListener>();
  private readonly lastIdleAtByConv = new Map<string, number>();

  constructor(onIdle?: TurnIdleListener) {
    if (onIdle) this.idleListeners.add(onIdle);
  }

  subscribeIdle(listener: TurnIdleListener): () => void {
    this.idleListeners.add(listener);
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  lastIdleAt(id: string): number {
    return this.lastIdleAtByConv.get(id) ?? 0;
  }

  private emitIdle(id: string): void {
    this.lastIdleAtByConv.set(id, Date.now());
    for (const listener of [...this.idleListeners]) {
      try {
        listener(id);
      } catch {
        // Never let an idle listener break queue settlement.
      }
    }
  }

  busyIds() { return this.tails.keys(); }

  sizes() {
    return { queues: this.tails.size, waitingTurns: this.waiting.size, activeTurns: this.active.size };
  }

  current(id: string) { return this.active.get(id); }
  queued(id: string) { return this.waiting.get(id)?.size ?? 0; }
  busy(id: string) { return this.tails.has(id); }

  enqueue(
    id: string,
    run: (turn: TurnGeneration) => Promise<void>,
    onQueuedCancel: () => void,
    queueKey?: string,
    opts?: { priority?: TurnPriority },
  ): Promise<void> {
    const turn = new TurnGeneration(onQueuedCancel, queueKey);
    const waiting = this.waiting.get(id) ?? new Set<TurnGeneration>();
    waiting.add(turn);
    this.waiting.set(id, waiting);

    const priority: TurnPriority = opts?.priority ?? 'user';
    const queue = this.queues.get(id) ?? [];
    this.queues.set(id, queue);

    let resolveSlot!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveSlot = resolve;
    });

    const entry: QueuedTurn = {
      turn,
      priority,
      start: () => {
        resolveSlot();
      },
    };

    const pickNextQueued = (): QueuedTurn | undefined => {
      const q = this.queues.get(id);
      if (!q || q.length === 0) return undefined;
      const userIdx = q.findIndex((item) => item.priority === 'user' && item.turn.state === 'QUEUED');
      if (userIdx >= 0) return q.splice(userIdx, 1)[0];
      while (q.length > 0) {
        const nextItem = q.shift()!;
        if (nextItem.turn.state === 'QUEUED') return nextItem;
      }
      return undefined;
    };

    const isFreshChain = !this.tails.has(id);
    let resolveIdle!: () => void;
    const idlePromise: Promise<void> = isFreshChain
      ? new Promise<void>((resolve) => {
          resolveIdle = resolve;
        })
      : this.tails.get(id)!;

    if (isFreshChain) {
      this.tails.set(id, idlePromise);
      this.resolveTails.set(id, resolveIdle);
      void Promise.resolve().then(() => {
        if (this.tails.get(id) !== idlePromise) return;
        entry.start();
      });
    } else {
      queue.push(entry);
    }

    const work = ready.then(async () => {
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

    // Only the queue settles failures; awaiting callers still receive their own error/result.
    void work
      .catch((err) => {
        console.error(`[rokbot-host] queued turn failed for agent ${id}:`, err instanceof Error ? err.message : err);
      })
      .finally(() => {
        if (this.tails.get(id) !== idlePromise) return;
        const nextEntry = pickNextQueued();
        if (nextEntry) {
          nextEntry.start();
        } else {
          this.queues.delete(id);
          this.tails.delete(id);
          const done = this.resolveTails.get(id);
          this.resolveTails.delete(id);
          done?.();
          this.emitIdle(id);
        }
      });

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
      const q = this.queues.get(id);
      if (q) {
        const idx = q.findIndex((item) => item.turn === turn);
        if (idx >= 0) q.splice(idx, 1);
      }
      turn.cancel();
      return;
    }
  }

  interrupt(id: string, discardSteers = false): void {
    const queued = this.waiting.get(id);
    this.waiting.delete(id);
    const q = this.queues.get(id);
    this.queues.delete(id);
    for (const turn of queued ?? []) turn.cancel();
    for (const item of q ?? []) item.start();
    this.active.get(id)?.cancel(discardSteers);
    // If nothing is actively running to advance the chain, release the idle waiter now.
    if (!this.active.has(id)) {
      this.tails.delete(id);
      const resolveIdle = this.resolveTails.get(id);
      this.resolveTails.delete(id);
      resolveIdle?.();
      if (resolveIdle) this.emitIdle(id);
    }
  }

  shutdown(): Promise<unknown> {
    for (const turn of this.active.values()) turn.cancel();
    return Promise.allSettled([...this.tails.values()]);
  }

  async drain(id: string): Promise<void> {
    while (this.tails.has(id)) await this.tails.get(id);
  }
}
