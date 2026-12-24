/**
 * Per-response ordering for user/agent messaging tools (`SendToUser`, `SendToAgent`, `message_agent`).
 * Guarantees messages written in one model response are delivered in written order,
 * with a bounded 15s wait cap and concurrent call-ID collision safety.
 *
 * Ported from `host/runtime/reliability/tool-order.mjs`.
 */

const ORDERED_TOOLS = new Set(['SendToUser', 'SendToAgent', 'message_agent']);
const MAX_WAIT_MS = 15_000;
const STALE_MS = 10 * 60_000;
const SHARED_MS = 60_000;

interface OrderEntry {
  previous?: Promise<void>;
  done: Promise<void>;
  resolve: () => void;
  createdAt: number;
}

const calls = new Map<string, OrderEntry>();
const shared = new Map<string, number>();
let sweepTimer: ReturnType<typeof setTimeout> | undefined;

function release(id: string, entry: OrderEntry): void {
  entry.resolve();
  if (calls.get(id) === entry) calls.delete(id);
  if (calls.size === 0 && sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = undefined;
  }
}

function scheduleSweep(): void {
  if (sweepTimer || calls.size === 0) return;
  const first = calls.values().next().value;
  if (!first) return;
  sweepTimer = setTimeout(
    () => {
      sweepTimer = undefined;
      const now = Date.now();
      for (const [id, entry] of calls) {
        if (entry.createdAt + STALE_MS > now) break;
        release(id, entry);
      }
      scheduleSweep();
    },
    Math.max(1, first.createdAt + STALE_MS - Date.now()),
  );
  sweepTimer.unref?.();
}

export interface OrderedCallRef {
  toolCallId: string;
  toolName: string;
}

/** Record one response's tool calls in written order. Returns a discard helper for unhanded calls. */
export function recordToolCallOrder(list: readonly OrderedCallRef[]): (toolCallId: string) => void {
  const now = Date.now();
  for (const [id, until] of shared) {
    if (until <= now) shared.delete(id);
  }
  const registered = new Map<string, OrderEntry>();
  const ordered = list.filter(
    (c) => ORDERED_TOOLS.has(c.toolName) && typeof c.toolCallId === 'string' && c.toolCallId.length > 0,
  );
  const seen = new Set<string>();
  for (const { toolCallId } of ordered) {
    if (seen.has(toolCallId)) {
      throw new Error('Ordered tool call ID is repeated in one response');
    }
    seen.add(toolCallId);
  }

  let previous: Promise<void> | undefined;
  for (const { toolCallId } of ordered) {
    const existing = calls.get(toolCallId);
    if (existing || shared.has(toolCallId)) {
      if (existing) release(toolCallId, existing);
      shared.set(toolCallId, now + SHARED_MS);
      continue;
    }
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    const entry: OrderEntry = { previous, done, resolve, createdAt: now };
    calls.set(toolCallId, entry);
    registered.set(toolCallId, entry);
    previous = done;
  }
  scheduleSweep();
  return (id: string) => {
    const entry = registered.get(id);
    if (entry) release(id, entry);
  };
}

/** Wait for the previous ordered call of the same response; returned function marks this call done. */
export async function awaitToolCallTurn(
  toolCallId: string,
  signal?: AbortSignal,
  opts: { maxWaitMs?: number } = {},
): Promise<() => void> {
  const entry = calls.get(toolCallId);
  if (!entry) return () => {};
  const maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS;
  const previous = entry.previous;
  if (previous && !signal?.aborted) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      previous,
      new Promise<void>((settle) => {
        timer = setTimeout(settle, maxWaitMs);
        timer.unref?.();
      }),
      new Promise<void>((settle) => {
        onAbort = settle;
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  return () => release(toolCallId, entry);
}

/** Clear all tracked entries (for tests). */
export function resetToolCallOrder(): void {
  for (const [id, entry] of [...calls.entries()]) {
    release(id, entry);
  }
  shared.clear();
}
