/**
 * Cooperative timeout & abort propagation policy for tool execution.
 * Combines caller `AbortSignal` with per-tool timeout budgets so stops/preemptions
 * cancel shell execs, HTTP fetches, MCP calls, and plugin tools cleanly.
 */

export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
export const DEFAULT_READ_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_NETWORK_TOOL_TIMEOUT_MS = 45_000;
export const DEFAULT_SHELL_TOOL_TIMEOUT_MS = 180_000;
export const DEFAULT_PLUGIN_TOOL_TIMEOUT_MS = 60_000;
export const DEFAULT_MCP_TOOL_TIMEOUT_MS = 60_000;
export const MAX_TOOL_TIMEOUT_MS = 3_600_000;

export function resolveToolTimeoutMs(toolName: string, requestedTimeoutMs?: number): number {
  if (
    typeof requestedTimeoutMs === 'number' &&
    Number.isFinite(requestedTimeoutMs) &&
    requestedTimeoutMs > 0
  ) {
    return Math.max(50, Math.min(MAX_TOOL_TIMEOUT_MS, Math.floor(requestedTimeoutMs)));
  }
  const envDefault = Number(process.env.ROKBOT_TOOL_TIMEOUT_MS);
  const fallback =
    Number.isFinite(envDefault) && envDefault > 0
      ? Math.max(1000, Math.min(MAX_TOOL_TIMEOUT_MS, Math.floor(envDefault)))
      : DEFAULT_TOOL_TIMEOUT_MS;

  const lower = String(toolName || '').toLowerCase();
  if (lower === 'message_agent') {
    return Math.max(fallback, 310_000);
  }
  if (lower === 'box_exec' || lower === 'await_shell' || lower === 'runralphloop') {
    return Math.max(fallback, DEFAULT_SHELL_TOOL_TIMEOUT_MS);
  }
  if (lower === 'acp_run' || lower === 'acp_send') {
    return Math.max(fallback, 600_000);
  }
  if (lower === 'webfetch' || lower === 'websearch') {
    return DEFAULT_NETWORK_TOOL_TIMEOUT_MS;
  }
  if (lower.startsWith('plugin_')) {
    return DEFAULT_PLUGIN_TOOL_TIMEOUT_MS;
  }
  if (lower.startsWith('conn_') || lower.startsWith('mcp')) {
    return DEFAULT_MCP_TOOL_TIMEOUT_MS;
  }
  if (
    lower === 'box_read_file' ||
    lower === 'box_read_files' ||
    lower === 'box_glob' ||
    lower === 'box_grep' ||
    lower === 'box_list_files'
  ) {
    return DEFAULT_READ_TOOL_TIMEOUT_MS;
  }
  return fallback;
}

export interface CooperativeSignalHandle {
  signal: AbortSignal;
  timedOut: () => boolean;
  dispose: () => void;
}

/**
 * Create a derived AbortSignal that aborts when either `parentSignal` aborts
 * or `timeoutMs` elapses. Always call `dispose()` in a `finally` block.
 */
export function createCooperativeToolSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
  reasonLabel = 'Tool execution timed out',
): CooperativeSignalHandle {
  const controller = new AbortController();
  let didTimeout = false;

  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      const reason =
        parentSignal?.reason instanceof Error
          ? parentSignal.reason
          : new DOMException(String(parentSignal?.reason ?? 'Aborted'), 'AbortError');
      controller.abort(reason);
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      didTimeout = true;
      if (!controller.signal.aborted) {
        const err = new Error(`${reasonLabel} after ${Math.round(timeoutMs)}ms`);
        err.name = 'TimeoutError';
        controller.abort(err);
      }
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    dispose: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

/**
 * Race `promise` against `signal` aborting. Rejects with an Error named `AbortError`
 * (or the signal's `TimeoutError` reason) when aborted before settling.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  label = 'Operation',
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    const err =
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error(`${label} aborted`), { name: 'AbortError' });
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err =
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error(`${label} aborted`), { name: 'AbortError' });
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
