import { HttpError } from '../util/http.js';

const WINDOW_MS = 10 * 60_000;
const MAX_COMPACTIONS = 6;
const MAX_AGENTS = 32;

/** Recency is the last charged compaction, not a rejected or no-op request.
 * Overlapping runs for one agent share a window and pin it until all settle. */
export class CompactionHistory extends Map<string, number[]> {
  private readonly pending = new Map<string, number>();

  constructor(private readonly busy: (agentId: string) => boolean) {
    super();
  }

  async run<T>(
    agentId: string,
    work: (now: number, record: () => void) => Promise<T>,
  ): Promise<T> {
    const now = Date.now();
    const recent = (this.get(agentId) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= MAX_COMPACTIONS) {
      throw new HttpError(429, 'context compaction rate limit exceeded (max 6 per 10 min)');
    }

    this.pending.set(agentId, (this.pending.get(agentId) ?? 0) + 1);
    try {
      // Both callers record synchronously after validation, before their first await.
      return await work(now, () => {
        recent.push(now);
        this.delete(agentId);
        this.set(agentId, recent);
        this.trim(now);
      });
    } finally {
      const remaining = this.pending.get(agentId)! - 1;
      if (remaining) this.pending.set(agentId, remaining);
      else this.pending.delete(agentId);
      this.trim(Date.now());
    }
  }

  trim(now = Date.now()): void {
    for (const [id, times] of this) {
      if (this.size <= MAX_AGENTS && now - times[times.length - 1]! < WINDOW_MS) break;
      if (!this.pending.has(id) && !this.busy(id)) this.delete(id);
    }
  }
}
