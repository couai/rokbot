/**
 * Trimmed port of `@anysphere/agent` `abort-drain.js` and `tools/tool-timeout-suspension.js`
 * (from upstream `7891cb0`).
 *
 * Strips OpenTelemetry counters, logger contexts, and DI keys while preserving:
 * - Bounded draining of fire-and-forget checkpoint/write promises on abort/error.
 * - Reference-counted suspension of tool execution timeouts during interactive waits
 *   (user approval, widget/form cards, or human handoff).
 */

export const ABORT_DRAIN_TIMEOUT_MS = 5_000;

export class FireAndForgetCheckpointWrites {
  private readonly inFlight = new Set<Promise<unknown>>();

  track(write: Promise<unknown>): void {
    this.inFlight.add(write);
    const settle = () => {
      this.inFlight.delete(write);
    };
    void write.then(settle, settle);
  }

  get size(): number {
    return this.inFlight.size;
  }

  /** Resolves once every write tracked so far, and any tracked meanwhile, has settled. */
  async settled(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }
}

export async function drainPendingWrites(
  tracker: FireAndForgetCheckpointWrites,
  timeoutMs: number = ABORT_DRAIN_TIMEOUT_MS,
): Promise<'drained' | 'timed_out'> {
  if (tracker.size === 0) return 'drained';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race<'drained' | 'timed_out'>([
      tracker.settled().then(() => 'drained' as const),
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Reference-counted suspension handle for tool execution timeouts.
 * While `isSuspended` is true, `runWithSuspendableTimeout` pauses its countdown.
 */
export class ToolTimeoutSuspension {
  private depth = 0;
  private resumeWaiters: Array<() => void> = [];
  private listeners: Array<(suspended: boolean) => void> = [];

  get isSuspended(): boolean {
    return this.depth > 0;
  }

  suspend(): () => void {
    const wasSuspended = this.depth > 0;
    this.depth += 1;
    if (!wasSuspended) {
      for (const listener of [...this.listeners]) {
        listener(true);
      }
    }
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.depth = Math.max(0, this.depth - 1);
      if (this.depth === 0) {
        const waiters = this.resumeWaiters;
        this.resumeWaiters = [];
        for (const w of waiters) w();
        for (const listener of [...this.listeners]) {
          listener(false);
        }
      }
    };
  }

  onChange(listener: (suspended: boolean) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  async waitUntilResumed(signal?: AbortSignal): Promise<void> {
    if (this.depth === 0) return;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted while suspended', 'AbortError');
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onResume = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        const idx = this.resumeWaiters.indexOf(onResume);
        if (idx >= 0) this.resumeWaiters.splice(idx, 1);
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('Aborted while suspended', 'AbortError'),
        );
      };
      this.resumeWaiters.push(onResume);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export async function withToolExecutionTimeoutSuspended<T>(
  suspension: ToolTimeoutSuspension | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (suspension === undefined) {
    return await fn();
  }
  const resume = suspension.suspend();
  try {
    return await fn();
  } finally {
    resume();
  }
}

/**
 * Runs `fn(signal)` with a timeout that only accumulates elapsed time while `suspension`
 * is NOT active (i.e. pauses while awaiting user approval / interactive UI cards).
 */
export async function runWithSuspendableTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  opts: {
    timeoutMs: number;
    parentSignal?: AbortSignal;
    suspension?: ToolTimeoutSuspension;
  },
): Promise<T> {
  const controller = new AbortController();
  let remainingMs = Math.max(1, opts.timeoutMs);
  let activeStartedAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const pauseCountdown = () => {
    if (activeStartedAt !== undefined) {
      remainingMs = Math.max(0, remainingMs - (Date.now() - activeStartedAt));
      activeStartedAt = undefined;
    }
    clearTimer();
  };

  const armCountdown = () => {
    if (finished || controller.signal.aborted) return;
    if (opts.suspension?.isSuspended) return;
    clearTimer();
    if (remainingMs <= 0) {
      const err = new DOMException(
        `Tool execution timed out after ${opts.timeoutMs}ms`,
        'TimeoutError',
      );
      controller.abort(err);
      return;
    }
    activeStartedAt = Date.now();
    timer = setTimeout(() => {
      activeStartedAt = undefined;
      const err = new DOMException(
        `Tool execution timed out after ${opts.timeoutMs}ms`,
        'TimeoutError',
      );
      controller.abort(err);
    }, remainingMs);
    timer.unref?.();
  };

  const onParentAbort = () => {
    clearTimer();
    activeStartedAt = undefined;
    controller.abort(opts.parentSignal?.reason);
  };

  if (opts.parentSignal) {
    if (opts.parentSignal.aborted) {
      onParentAbort();
    } else {
      opts.parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const unsubscribeSuspension = opts.suspension?.onChange((suspended) => {
    if (suspended) {
      pauseCountdown();
    } else {
      armCountdown();
    }
  });

  armCountdown();

  try {
    return await fn(controller.signal);
  } finally {
    finished = true;
    clearTimer();
    unsubscribeSuspension?.();
    opts.parentSignal?.removeEventListener('abort', onParentAbort);
  }
}
