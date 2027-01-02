export type SuggestionSchedulerRejectionReason =
  | 'queue-saturated'
  | 'queue-timeout'
  | 'superseded'
  | 'aborted';

export class SuggestionSchedulerError extends Error {
  readonly reason: SuggestionSchedulerRejectionReason;

  constructor(reason: SuggestionSchedulerRejectionReason, message?: string) {
    super(message ?? `suggestion scheduler rejected (${reason})`);
    this.name = 'SuggestionSchedulerError';
    this.reason = reason;
  }
}

export interface SuggestionSchedulerStats {
  active: number;
  queued: number;
  maxConcurrent: number;
  maxQueue: number;
  maxObservedConcurrent: number;
  completed: number;
  saturated: number;
  superseded: number;
  aborted: number;
}

interface Waiter {
  key: string;
  signal?: AbortSignal;
  grant: () => void;
  reject: (err: SuggestionSchedulerError) => void;
  cleanup: () => void;
}

/**
 * Bounded-concurrency, low-priority sidecar scheduler for typing suggestions & inline completion.
 * - Caps concurrent suggestion LLM calls so bursts cannot starve foreground chat turns.
 * - Coalesces same-(user, agent, kind) queued waiters (latest draft supersedes older queued draft).
 * - Fails fast with `SuggestionSchedulerError` when the tiny wait queue is saturated or timed out.
 */
export class SuggestionLlmScheduler {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private readonly maxQueueWaitMs: number;
  private active = 0;
  private maxObservedConcurrent = 0;
  private completed = 0;
  private saturated = 0;
  private superseded = 0;
  private aborted = 0;
  private readonly queue: Waiter[] = [];

  constructor(opts?: {
    maxConcurrent?: number;
    maxQueue?: number;
    maxQueueWaitMs?: number;
  }) {
    this.maxConcurrent = Math.max(1, opts?.maxConcurrent ?? 2);
    this.maxQueue = Math.max(0, opts?.maxQueue ?? 2);
    this.maxQueueWaitMs = Math.max(20, opts?.maxQueueWaitMs ?? 250);
  }

  getStats(): SuggestionSchedulerStats {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrent: this.maxConcurrent,
      maxQueue: this.maxQueue,
      maxObservedConcurrent: this.maxObservedConcurrent,
      completed: this.completed,
      saturated: this.saturated,
      superseded: this.superseded,
      aborted: this.aborted,
    };
  }

  async run<T>(opts: {
    key: string;
    signal?: AbortSignal;
    fn: () => Promise<T>;
  }): Promise<T> {
    if (opts.signal?.aborted) {
      this.aborted += 1;
      throw new SuggestionSchedulerError('aborted');
    }

    await this.acquire(opts.key, opts.signal);
    try {
      return await opts.fn();
    } finally {
      this.release();
    }
  }

  private acquire(key: string, signal?: AbortSignal): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      if (this.active > this.maxObservedConcurrent) {
        this.maxObservedConcurrent = this.active;
      }
      return Promise.resolve();
    }

    // Latest-wins coalescing for queued waiters sharing the same (user, agent, kind) lane.
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const existing = this.queue[i]!;
      if (existing.key === key) {
        this.queue.splice(i, 1);
        existing.cleanup();
        this.superseded += 1;
        existing.reject(new SuggestionSchedulerError('superseded'));
      }
    }

    if (this.queue.length >= this.maxQueue) {
      this.saturated += 1;
      return Promise.reject(new SuggestionSchedulerError('queue-saturated'));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        removeWaiter();
        cleanup();
        this.aborted += 1;
        reject(new SuggestionSchedulerError('aborted'));
      };
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const removeWaiter = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
      };
      const waiter: Waiter = {
        key,
        signal,
        cleanup,
        grant: () => {
          if (settled) return;
          settled = true;
          cleanup();
          this.active += 1;
          if (this.active > this.maxObservedConcurrent) {
            this.maxObservedConcurrent = this.active;
          }
          resolve();
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };

      this.queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        removeWaiter();
        cleanup();
        this.saturated += 1;
        reject(new SuggestionSchedulerError('queue-timeout'));
      }, this.maxQueueWaitMs);
      timer.unref?.();
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.completed += 1;
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal?.aborted) {
        next.cleanup();
        this.aborted += 1;
        next.reject(new SuggestionSchedulerError('aborted'));
        continue;
      }
      next.grant();
      return;
    }
  }
}

const schedulersByScope = new WeakMap<object, SuggestionLlmScheduler>();

export function getSuggestionScheduler(scope: object): SuggestionLlmScheduler {
  let sched = schedulersByScope.get(scope);
  if (!sched) {
    sched = new SuggestionLlmScheduler();
    schedulersByScope.set(scope, sched);
  }
  return sched;
}

export function setSuggestionSchedulerForTesting(
  scope: object,
  scheduler: SuggestionLlmScheduler,
): void {
  schedulersByScope.set(scope, scheduler);
}
