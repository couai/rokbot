/**
 * Idle auto-compaction scheduler (parity with legacy `host/runtime/auto-compaction.mjs`).
 * Compacts quiet conversations during idle windows instead of stalling the user's next turn.
 */

export interface IdleCompactionConfig {
  idleMs: number;
  minGrowthTokens: number;
  capPercent: number;
  failureCooldownMs: number;
  pollIntervalMs: number;
}

export const DEFAULT_AUTO_COMPACTION_CONFIG: IdleCompactionConfig = {
  idleMs: 5 * 60_000,
  minGrowthTokens: 1_000,
  capPercent: 90,
  failureCooldownMs: 60_000,
  pollIntervalMs: 30_000,
};

interface TrackedAgentState {
  lastActivityAtMs: number;
  estimatedTokens: number;
  lastCompactedTokens: number;
  lastFailureAtMs: number;
  inFlight: boolean;
}

export class IdleCompactionScheduler {
  private readonly cfg: IdleCompactionConfig;
  private readonly states = new Map<string, TrackedAgentState>();
  private readonly activeControllers = new Map<string, AbortController>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly handlers: {
      isRunning: (agentId: string) => boolean;
      /** Null disables all scheduled work, including bloat-only micro-compaction. */
      getContextWindowTokens: (agentId: string) => number | null;
      /** Configured summary threshold (profile summaryThresholdTokens) in tokens; null/0 = unset. */
      getSummaryThresholdTokens?: (agentId: string) => number | null;
      getMinIdleMs?: (agentId: string) => number;
      hasMicroCompactableBloat?: (agentId: string) => boolean;
      compactAgent: (agentId: string, estimatedTokens: number) => Promise<boolean>;
    },
    config: Partial<IdleCompactionConfig> = {},
  ) {
    this.cfg = { ...DEFAULT_AUTO_COMPACTION_CONFIG, ...config };
  }

  markActivity(agentId: string, estimatedTokens: number, now = Date.now()): void {
    const prev = this.states.get(agentId);
    this.states.set(agentId, {
      lastActivityAtMs: now,
      estimatedTokens: Math.max(0, Math.floor(estimatedTokens)),
      lastCompactedTokens: prev?.lastCompactedTokens ?? 0,
      lastFailureAtMs: prev?.lastFailureAtMs ?? 0,
      inFlight: prev?.inFlight ?? false,
    });
  }

  abortAgent(agentId: string): void {
    const ac = this.activeControllers.get(agentId);
    if (ac) {
      ac.abort(new DOMException('Idle compaction cancelled', 'AbortError'));
      this.activeControllers.delete(agentId);
    }
  }

  getAbortSignal(agentId: string): AbortSignal | undefined {
    return this.activeControllers.get(agentId)?.signal;
  }

  forgetAgent(agentId: string): void {
    this.abortAgent(agentId);
    this.states.delete(agentId);
  }

  recordCompacted(agentId: string, remainingTokens = 0): void {
    const prev = this.states.get(agentId);
    if (!prev) return;
    prev.lastCompactedTokens = Math.max(0, Math.floor(remainingTokens));
    prev.estimatedTokens = Math.max(0, Math.floor(remainingTokens));
  }

  shouldCompactAgent(
    agentId: string,
    opts: { isRunning?: boolean; contextWindowTokens?: number; now?: number } = {},
  ): boolean {
    const st = this.states.get(agentId);
    if (!st || st.inFlight) return false;
    const now = opts.now ?? Date.now();
    if (opts.isRunning ?? this.handlers.isRunning(agentId)) return false;
    if (now - st.lastActivityAtMs < this.cfg.idleMs) return false;
    if (st.lastFailureAtMs > 0 && now - st.lastFailureAtMs < this.cfg.failureCooldownMs) {
      return false;
    }
    const window = opts.contextWindowTokens ?? this.handlers.getContextWindowTokens(agentId);
    if (window === null) return false;
    const windowTokens = Math.max(1_000, window);
    const pct = (st.estimatedTokens / windowTokens) * 100;
    const grewEnough = st.estimatedTokens - st.lastCompactedTokens >= this.cfg.minGrowthTokens;
    if (pct >= this.cfg.capPercent) return true;
    const ttlIdleMs = Math.max(this.cfg.idleMs, this.handlers.getMinIdleMs?.(agentId) ?? 0);
    if (now - st.lastActivityAtMs < ttlIdleMs) return false;
    const configuredThreshold = this.handlers.getSummaryThresholdTokens?.(agentId) ?? 0;
    if (configuredThreshold > 0 && st.estimatedTokens >= configuredThreshold) return true;
    if (grewEnough && pct >= 55) return true;
    if (this.handlers.hasMicroCompactableBloat?.(agentId)) return true;
    return false;
  }

  async tick(now = Date.now()): Promise<string[]> {
    const triggered: string[] = [];
    for (const [agentId, st] of this.states.entries()) {
      if (!this.shouldCompactAgent(agentId, { now })) continue;
      st.inFlight = true;
      triggered.push(agentId);
      const tokens = st.estimatedTokens;
      const ac = new AbortController();
      this.activeControllers.set(agentId, ac);
      try {
        const ok = await this.handlers.compactAgent(agentId, tokens);
        if (!ac.signal.aborted) {
          if (ok) {
            st.lastCompactedTokens = 0;
            st.estimatedTokens = 0;
            st.lastFailureAtMs = 0;
          } else {
            st.lastFailureAtMs = Date.now();
          }
        }
      } catch {
        if (!ac.signal.aborted) {
          st.lastFailureAtMs = Date.now();
        }
      } finally {
        if (this.activeControllers.get(agentId) === ac) {
          this.activeControllers.delete(agentId);
        }
        st.inFlight = false;
        const latest = this.states.get(agentId);
        if (latest) latest.inFlight = false;
      }
    }
    return triggered;
  }

  start(): void {
    if (this.timer) return;
    if (process.env.ROKBOT_IDLE_COMPACTION === '0') return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.cfg.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const ac of this.activeControllers.values()) {
      ac.abort(new DOMException('Idle compaction stopped', 'AbortError'));
    }
    this.activeControllers.clear();
  }
}
