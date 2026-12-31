export const DEFAULT_POWER_WAKE_DEBOUNCE_MS = 1_500;

export interface ReconnectableService {
  reconnect: () => void;
}

export interface CreatePowerWakeHandlerOptions {
  debounceMs?: number;
  now?: () => number;
  onBroadcastPowerResume: () => void;
  restartHostStreams: () => void;
  restoreDockVisibility: () => void;
  ensureTailcatHealthyOnWake: () => Promise<boolean>;
  refreshTailcatLinkOnUnhealthy: () => void;
  getActiveAccount: () => Promise<unknown>;
  getReconnectServices: () => ReadonlyArray<ReconnectableService | null | undefined>;
}

/**
 * Reconnects all non-null desktop remote services (CUA relay, Agy Remote, Coding Workbench)
 * after an active account is confirmed, isolating per-service errors.
 */
export function reconnectActiveRemoteServices(
  services: ReadonlyArray<ReconnectableService | null | undefined>,
): void {
  for (const service of services) {
    if (!service) continue;
    try {
      service.reconnect();
    } catch {
      // keep remaining services reconnecting even if one throws
    }
  }
}

/**
 * Creates a debounced wake handler for Electron `powerMonitor` `resume` / `unlock-screen`
 * events, coalescing rapid consecutive wake notifications within `debounceMs` (default 1500ms).
 */
export function createPowerWakeHandler(opts: CreatePowerWakeHandlerOptions): () => Promise<boolean> {
  const debounceMs = opts.debounceMs ?? DEFAULT_POWER_WAKE_DEBOUNCE_MS;
  const now = opts.now ?? Date.now;
  let lastWakeAtMs: number | null = null;

  return async () => {
    const currentNow = now();
    if (lastWakeAtMs !== null && currentNow >= lastWakeAtMs && currentNow - lastWakeAtMs < debounceMs) {
      return false;
    }
    lastWakeAtMs = currentNow;

    try {
      opts.onBroadcastPowerResume();
    } catch {
      // ignore broadcast errors on wake
    }

    try {
      opts.restartHostStreams();
    } catch {
      // ignore stream restart errors on wake
    }

    try {
      opts.restoreDockVisibility();
    } catch {
      // ignore dock recovery errors on wake
    }

    const tailcatPromise = Promise.resolve()
      .then(() => opts.ensureTailcatHealthyOnWake())
      .then((ok) => {
        if (!ok) {
          opts.refreshTailcatLinkOnUnhealthy();
        }
      })
      .catch(() => undefined);

    const servicesPromise = Promise.resolve()
      .then(() => opts.getActiveAccount())
      .then((acc) => {
        if (acc) {
          reconnectActiveRemoteServices(opts.getReconnectServices());
        }
      })
      .catch(() => undefined);

    await Promise.allSettled([tailcatPromise, servicesPromise]);
    return true;
  };
}
