export const DEFAULT_ACTIVITY_MAP_MAX_ENTRIES = 512;
export const DEFAULT_ACTIVITY_MAP_TTL_MS = 15 * 60 * 1000;

export interface BoundedTtlMapOptions<V> {
  maxEntries?: number;
  ttlMs?: number;
  getTimestamp: (value: V) => number;
  now?: () => number;
}

/**
 * Bounded LRU Map with TTL expiration sweeps on read/write.
 * Preserves full `Map<K, V>` compatibility for existing callers and test doubles.
 */
export class BoundedTtlMap<K, V> extends Map<K, V> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly getTimestamp: (value: V) => number;
  private readonly now: () => number;

  constructor(opts: BoundedTtlMapOptions<V>) {
    super();
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_ACTIVITY_MAP_MAX_ENTRIES);
    this.ttlMs = Math.max(0, opts.ttlMs ?? DEFAULT_ACTIVITY_MAP_TTL_MS);
    this.getTimestamp = opts.getTimestamp;
    this.now = opts.now ?? (() => Date.now());
  }

  private isExpired(value: V, now: number): boolean {
    if (this.ttlMs <= 0) return false;
    return now - this.getTimestamp(value) > this.ttlMs;
  }

  pruneExpired(now = this.now()): number {
    if (this.ttlMs <= 0) return 0;
    let removed = 0;
    for (const [k, v] of super.entries()) {
      if (this.isExpired(v, now)) {
        super.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  override get(key: K): V | undefined {
    const val = super.get(key);
    if (val === undefined) return undefined;
    if (this.isExpired(val, this.now())) {
      super.delete(key);
      return undefined;
    }
    if (super.size > 1) {
      super.delete(key);
      super.set(key, val);
    }
    return val;
  }

  override has(key: K): boolean {
    const val = super.get(key);
    if (val === undefined) return false;
    if (this.isExpired(val, this.now())) {
      super.delete(key);
      return false;
    }
    return true;
  }

  override set(key: K, value: V): this {
    const now = this.now();
    this.pruneExpired(now);
    super.delete(key);
    super.set(key, value);
    while (super.size > this.maxEntries) {
      const oldestKey = super.keys().next().value;
      if (oldestKey === undefined) break;
      super.delete(oldestKey);
    }
    return this;
  }
}

export interface StickyWorkerEntry {
  subagentId: string;
  summary: string;
  settledAtMs: number;
  worktreePath?: string;
}

export interface VoiceDispatchedEntry {
  task: string;
  atMs: number;
}

export interface VoiceWorkerOutcomeEntry {
  subagentId: string;
  task: string;
  status: 'done' | 'error' | 'aborted';
  summary: string;
  atMs: number;
}

/** Mutable progress shared by worker execution, completion callbacks and the live UI. */
export class WorkerActivity {
  readonly backgroundWakeSkip = new Set<string>();
  readonly lastStickyWorkerByConv = new BoundedTtlMap<string, StickyWorkerEntry>({
    maxEntries: DEFAULT_ACTIVITY_MAP_MAX_ENTRIES,
    ttlMs: DEFAULT_ACTIVITY_MAP_TTL_MS,
    getTimestamp: (entry) => entry.settledAtMs,
  });
  readonly subagentLiveActivity = new Map<
    string,
    { activity: string; toolName: string; startedAtMs: number }
  >();
  readonly workerChangedFiles = new Map<string, string[]>();
}

/** Voice workers have independent sticky sessions and completion notices. */
export class VoiceActivity {
  readonly voiceDispatchedAgents = new BoundedTtlMap<string, VoiceDispatchedEntry>({
    maxEntries: DEFAULT_ACTIVITY_MAP_MAX_ENTRIES,
    ttlMs: DEFAULT_ACTIVITY_MAP_TTL_MS,
    getTimestamp: (entry) => entry.atMs,
  });
  readonly lastStickyVoiceWorkerByConv = new BoundedTtlMap<string, StickyWorkerEntry>({
    maxEntries: DEFAULT_ACTIVITY_MAP_MAX_ENTRIES,
    ttlMs: DEFAULT_ACTIVITY_MAP_TTL_MS,
    getTimestamp: (entry) => entry.settledAtMs,
  });
  readonly recentVoiceWorkerOutcomesByAgent = new BoundedTtlMap<string, VoiceWorkerOutcomeEntry[]>({
    maxEntries: DEFAULT_ACTIVITY_MAP_MAX_ENTRIES,
    ttlMs: DEFAULT_ACTIVITY_MAP_TTL_MS,
    getTimestamp: (outcomes) => outcomes.reduce((max, o) => Math.max(max, o.atMs), 0),
  });
  onVoiceMainThreadNotice?: (notice: {
    agentId: string;
    userId: string;
    kind: 'approval-needed' | 'task-completed' | 'task-failed';
    summary: string;
    subagentId?: string;
    origin?: 'voice' | 'main';
  }) => void;
}
