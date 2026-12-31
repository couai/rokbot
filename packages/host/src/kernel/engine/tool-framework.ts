/**
 * Trimmed port of `@anysphere/agent` `tools/core.js`, `tool-step.js`, and
 * `tool-stream-executor.js` (from `7891cb0`).
 *
 * Strips proto tool descriptors, OpenTelemetry spans, and dynamic cursor namespaces
 * while preserving:
 * - Error classification & deferred-interaction pause propagation.
 * - Per-step tool lifecycle tracking (`ToolStep`).
 * - Concurrent batching of contiguous read-only tools with strict original replay order
 *   and zero dropped sibling calls when an approval/card pauses the batch.
 */

import { COMPUTER_DRIVER_TOOL_SPEC, NATIVE_COMPUTER_TOOLS } from '../computer-tools.js';
import type { ToolCall, ToolSpec } from '../providers/types.js';
import { KERNEL_TOOL_SPECS } from '../tools/specs.js';

export type ToolErrorClassification =
  | 'none'
  | 'timeout'
  | 'aborted'
  | 'deferred_interaction'
  | 'validation'
  | 'permission'
  | 'environment'
  | 'unknown';

export type DeferredInteractionKind = 'approval' | 'widget' | 'user-form' | 'handoff';

export interface ExecutedToolOutcome<TResult = unknown> {
  toolCall: ToolCall;
  index: number;
  result: TResult;
  isError: boolean;
  classification: ToolErrorClassification;
}

export class DeferredInteractionPauseError<TResult = unknown> extends Error {
  readonly kind: DeferredInteractionKind;
  readonly pausedToolCallId: string;
  readonly completedBeforeDeferral: ExecutedToolOutcome<TResult>[];
  readonly remainingToolCalls: ToolCall[];

  constructor(params: {
    kind: DeferredInteractionKind;
    pausedToolCallId: string;
    message?: string;
    completedBeforeDeferral?: ExecutedToolOutcome<TResult>[];
    remainingToolCalls?: ToolCall[];
  }) {
    super(params.message ?? `Tool call paused for ${params.kind}`);
    this.name = 'DeferredInteractionPauseError';
    this.kind = params.kind;
    this.pausedToolCallId = params.pausedToolCallId;
    this.completedBeforeDeferral = params.completedBeforeDeferral ?? [];
    this.remainingToolCalls = params.remainingToolCalls ?? [];
  }
}

export function isDeferredInteractionPause(err: unknown): err is DeferredInteractionPauseError {
  return err instanceof DeferredInteractionPauseError;
}

export function isAbortLikeError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'ToolCallAbortedError');
}

export function classifyToolError(err: unknown): ToolErrorClassification {
  if (err === null || err === undefined) return 'none';
  if (isDeferredInteractionPause(err)) return 'deferred_interaction';
  if (isAbortLikeError(err)) return 'aborted';
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || /timed?\s*out/i.test(err.message)) return 'timeout';
    if (/permission|denied|unauthorized|forbidden|not allowed/i.test(err.message)) return 'permission';
    if (/invalid|required|missing|expected|schema|parse/i.test(err.message)) return 'validation';
    if (/ENOENT|EACCES|ECONNREFUSED|ENOTFOUND|EPIPE|unavailable/i.test(err.message)) return 'environment';
  }
  return 'unknown';
}

/**
 * All built-in tool specs (kernel + native computer tools).
 * Single source of truth for `READ_ONLY_CONCURRENT_TOOLS`.
 */
export const ALL_BUILTIN_TOOL_SPECS: readonly ToolSpec[] = [
  ...KERNEL_TOOL_SPECS,
  ...NATIVE_COMPUTER_TOOLS,
  COMPUTER_DRIVER_TOOL_SPEC,
];

/**
 * Read-only tools safe to execute concurrently within a contiguous batch.
 * Derived directly from `readOnlyHint: true` on `ALL_BUILTIN_TOOL_SPECS` — never hand-maintained.
 * Any tool NOT in this set acts as a sequential barrier so mutating, approval-gated,
 * interactive, and MCP write operations keep strict sequential ordering.
 */
export const READ_ONLY_CONCURRENT_TOOLS: ReadonlySet<string> = new Set(
  ALL_BUILTIN_TOOL_SPECS.filter((t) => t.readOnlyHint === true).map((t) => t.name),
);

interface TrackedToolCall {
  toolCallId: string;
  toolName: string;
  done: boolean;
  failed: boolean;
  settled: Promise<void>;
}

/** Trimmed `ToolStep` tracker from `@anysphere/agent/dist/tool-step.js`. */
export class ToolStep {
  private readonly calls: TrackedToolCall[] = [];

  constructor(private readonly isAttemptDiscarded: () => boolean = () => false) {}

  track<T>(
    toolCallId: string,
    toolName: string,
    execution: Promise<T>,
    isFailure: (value: T) => boolean = () => false,
  ): void {
    const call: TrackedToolCall = {
      toolCallId,
      toolName,
      done: false,
      failed: false,
      settled: execution.then(
        (value) => {
          call.done = true;
          call.failed = isFailure(value) && !this.isAttemptDiscarded();
        },
        () => {
          call.done = true;
          call.failed = !this.isAttemptDiscarded();
        },
      ),
    };
    this.calls.push(call);
  }

  settled(toolCallId: string): Promise<void> | undefined {
    return this.calls.find((c) => c.toolCallId === toolCallId)?.settled;
  }

  failedCalls(): string[] {
    return this.calls.filter((c) => c.failed).map((c) => c.toolCallId);
  }

  async waitAll(): Promise<void> {
    await Promise.allSettled(this.calls.map((c) => c.settled));
  }
}

export type ToolBatchStepResult<TResult> =
  | {
      status: 'completed';
      outcome: ExecutedToolOutcome<TResult>;
    }
  | {
      status: 'paused';
      kind: DeferredInteractionKind;
    };

export type ToolBatchResult<TResult> =
  | {
      paused: false;
      outcomes: ExecutedToolOutcome<TResult>[];
      remainingToolCalls: [];
    }
  | {
      paused: true;
      kind: DeferredInteractionKind;
      pausedIndex: number;
      pausedToolCall: ToolCall;
      completedOutcomes: ExecutedToolOutcome<TResult>[];
      remainingToolCalls: ToolCall[];
    };

async function runWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, localIdx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;

  const runners = Array.from({ length: maxWorkers }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx]!;
      results[idx] = await worker(item, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export interface ToolBatchPartition {
  concurrent: boolean;
  items: Array<{ tc: ToolCall; index: number }>;
}

/**
 * Partition tool calls into contiguous concurrent runs vs sequential barriers.
 * When `canShareConcurrentBatch` is provided, a concurrent-safe tool that conflicts
 * with an earlier item in the current concurrent run (e.g. overlapping file path)
 * starts a new run instead of running alongside it.
 */
export function partitionToolBatches(
  toolCalls: readonly ToolCall[],
  opts: {
    readOnlySet?: ReadonlySet<string>;
    isConcurrentSafe?: (tc: ToolCall) => boolean;
    canShareConcurrentBatch?: (batch: readonly ToolCall[], candidate: ToolCall) => boolean;
  } = {},
): ToolBatchPartition[] {
  const readOnlySet = opts.readOnlySet ?? READ_ONLY_CONCURRENT_TOOLS;
  const canRunConcurrently = (tc: ToolCall) =>
    opts.isConcurrentSafe ? opts.isConcurrentSafe(tc) : readOnlySet.has(tc.name);

  const partitions: ToolBatchPartition[] = [];
  for (let index = 0; index < toolCalls.length; index++) {
    const tc = toolCalls[index]!;
    if (!canRunConcurrently(tc)) {
      partitions.push({ concurrent: false, items: [{ tc, index }] });
      continue;
    }
    const prev = partitions[partitions.length - 1];
    if (
      prev &&
      prev.concurrent &&
      (!opts.canShareConcurrentBatch ||
        opts.canShareConcurrentBatch(
          prev.items.map((item) => item.tc),
          tc,
        ))
    ) {
      prev.items.push({ tc, index });
    } else {
      partitions.push({ concurrent: true, items: [{ tc, index }] });
    }
  }
  return partitions;
}

/**
 * Executes a batch of tool calls from one assistant response:
 * - Contiguous concurrent-safe runs execute concurrently (up to `maxConcurrency`, default 8).
 * - Any non-concurrent tool (or conflicting tool split by `partitionToolBatches`) acts as a barrier.
 * - Results are emitted via `onOutcome` in strict original tool-call replay order.
 * - If any call returns `{ status: 'paused' }` (approval / widget / form), already-started
 *   sibling calls finish cleanly and ALL remaining calls are returned in `remainingToolCalls`.
 */
export async function executeToolBatch<TResult>(
  toolCalls: ToolCall[],
  opts: {
    maxConcurrency?: number;
    readOnlySet?: ReadonlySet<string>;
    isConcurrentSafe?: (tc: ToolCall) => boolean;
    canShareConcurrentBatch?: (batch: readonly ToolCall[], candidate: ToolCall) => boolean;
    executeOne: (tc: ToolCall, index: number) => Promise<ToolBatchStepResult<TResult>>;
    prepareOutcome?: (outcome: ExecutedToolOutcome<TResult>) => Promise<void> | void;
    onOutcome?: (outcome: ExecutedToolOutcome<TResult>) => Promise<void> | void;
    step?: ToolStep;
  },
): Promise<ToolBatchResult<TResult>> {
  const maxConcurrency = Math.max(1, opts.maxConcurrency ?? 8);
  const partitions = partitionToolBatches(toolCalls, opts);
  const completedOutcomes: ExecutedToolOutcome<TResult>[] = [];

  for (const partition of partitions) {
    if (partition.concurrent) {
      const run = partition.items;
      const shouldPrepare = Boolean(opts.prepareOutcome && run.length > 1);
      const stepResults = await runWithConcurrencyLimit(
        run,
        maxConcurrency,
        async ({ tc, index }) => {
          const p = (async () => {
            const res = await opts.executeOne(tc, index);
            if (shouldPrepare && res.status === 'completed') {
              await opts.prepareOutcome!(res.outcome);
            }
            return res;
          })();
          opts.step?.track(tc.id, tc.name, p, (v) => v.status === 'completed' && v.outcome.isError);
          return await p;
        },
      );

      for (let j = 0; j < stepResults.length; j++) {
        const res = stepResults[j]!;
        const entry = run[j]!;
        if (res.status === 'paused') {
          const remaining = toolCalls.slice(entry.index + 1);
          return {
            paused: true,
            kind: res.kind,
            pausedIndex: entry.index,
            pausedToolCall: entry.tc,
            completedOutcomes,
            remainingToolCalls: remaining,
          };
        }
        completedOutcomes.push(res.outcome);
        await opts.onOutcome?.(res.outcome);
      }
    } else {
      const { tc, index } = partition.items[0]!;
      const p = opts.executeOne(tc, index);
      opts.step?.track(tc.id, tc.name, p, (v) => v.status === 'completed' && v.outcome.isError);
      const res = await p;
      if (res.status === 'paused') {
        return {
          paused: true,
          kind: res.kind,
          pausedIndex: index,
          pausedToolCall: tc,
          completedOutcomes,
          remainingToolCalls: toolCalls.slice(index + 1),
        };
      }
      completedOutcomes.push(res.outcome);
      await opts.onOutcome?.(res.outcome);
    }
  }

  return {
    paused: false,
    outcomes: completedOutcomes,
    remainingToolCalls: [],
  };
}

interface PrefetchQueueItem {
  id: string;
  start: () => void;
}

/**
 * Bounded concurrent prefetcher for read-only tool calls emitted while the
 * assistant response is still streaming (`tool-stream-executor.js` parity).
 *
 * Non-read-only or disallowed tool calls are ignored so side-effecting and
 * approval-gated calls always remain strictly ordered inside `executeToolBatch`.
 * Stored promises always swallow unhandled rejections until consumed via `take()`.
 */
export class StreamingToolPrefetcher<TResult> {
  private readonly maxConcurrency: number;
  private readonly readOnlySet: ReadonlySet<string>;
  private readonly isReadOnlyFn?: (tc: ToolCall) => boolean;
  private readonly entries = new Map<string, Promise<TResult>>();
  private readonly queue: PrefetchQueueItem[] = [];
  private active = 0;
  private disposed = false;

  constructor(
    opts: {
      maxConcurrency?: number;
      readOnlySet?: ReadonlySet<string>;
      isReadOnly?: (tc: ToolCall) => boolean;
    } = {},
  ) {
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? 8);
    this.readOnlySet = opts.readOnlySet ?? READ_ONLY_CONCURRENT_TOOLS;
    this.isReadOnlyFn = opts.isReadOnly;
  }

  maybePrefetch(tc: ToolCall, canPrefetch: boolean, execute: () => Promise<TResult>): boolean {
    const readOnly = this.isReadOnlyFn ? this.isReadOnlyFn(tc) : this.readOnlySet.has(tc.name);
    if (this.disposed || !canPrefetch || !readOnly || this.entries.has(tc.id)) {
      return false;
    }

    let resolveEntry!: (value: TResult) => void;
    let rejectEntry!: (reason?: unknown) => void;
    const promise = new Promise<TResult>((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    // Prevent unhandledRejection if the stream aborts before `take(tc.id)` consumes it.
    promise.catch(() => {});
    this.entries.set(tc.id, promise);

    const start = () => {
      if (this.disposed) return;
      this.active += 1;
      Promise.resolve()
        .then(execute)
        .then(resolveEntry, rejectEntry)
        .finally(() => {
          this.active -= 1;
          this.pump();
        });
    };

    if (this.active < this.maxConcurrency) {
      start();
    } else {
      this.queue.push({ id: tc.id, start });
    }
    return true;
  }

  private pump(): void {
    while (!this.disposed && this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (!this.entries.has(next.id)) continue;
      next.start();
    }
  }

  has(toolCallId: string): boolean {
    return this.entries.has(toolCallId);
  }

  take(toolCallId: string): Promise<TResult> | undefined {
    const p = this.entries.get(toolCallId);
    if (p !== undefined) {
      this.entries.delete(toolCallId);
    }
    return p;
  }

  discardAll(): void {
    this.disposed = true;
    this.queue.length = 0;
    for (const p of this.entries.values()) {
      p.catch(() => {});
    }
    this.entries.clear();
  }
}
