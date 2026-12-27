/**
 * Settles approval cards when their lifetime runs out.
 *
 * Cards are written with an `expiresAtMs` (see `APPROVAL_CARD_TTL_MS`), but nothing acted on it:
 * the card entry, its `approvals` row and the agent's `awaitingUserResponse` all stayed pending
 * until somebody answered the card, so an expired request kept its agent flagged as waiting for
 * the user indefinitely. Clients only mask this by drawing the card as expired themselves.
 *
 * Every waiting card gets its own timer. A periodic sweep of the pending approvals catches cards
 * whose timer was lost, which also settles everything that expired while the Host was down.
 */

/** How often the pending approvals are checked for cards whose timer was lost. */
export const APPROVAL_SWEEP_INTERVAL_MS = 60_000;
/** A card's timer fires this long after its deadline, so `now >= expiresAtMs` holds when it settles. */
const EXPIRY_GRACE_MS = 250;
/** Node.js 32-bit signed setTimeout limit (~24.85 days); larger values overflow to 1ms. */
const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export interface PendingApproval {
  agentId: string;
  entryId: string;
  /** A card without a deadline never expires. */
  expiresAtMs: number | null;
}

export interface ApprovalExpiryDeps {
  /** Every approval still waiting. */
  listPending(): PendingApproval[];
  /** Settles one card as expired. Resolving without effect is fine when it is already settled. */
  expire(agentId: string, entryId: string): Promise<void>;
}

export class ApprovalExpirySweeper {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweeping: Promise<void> | null = null;

  constructor(private readonly deps: ApprovalExpiryDeps) {}

  /** Settles what is already overdue, arms timers for the rest and keeps checking. */
  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep(), APPROVAL_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    void this.sweep();
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Arms the timer of a card that is waiting. */
  schedule(agentId: string, entryId: string, expiresAtMs: number | null | undefined): void {
    if (typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return;
    const key = keyOf(agentId, entryId);
    if (this.timers.has(key)) return;
    const delay = Math.max(0, expiresAtMs - Date.now()) + EXPIRY_GRACE_MS;
    if (delay > MAX_SET_TIMEOUT_MS) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.settle(agentId, entryId);
    }, delay);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  /** Drops the timer of a card that was settled or removed some other way. */
  forget(agentId: string, entryId: string): void {
    const key = keyOf(agentId, entryId);
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
  }

  /** Settles every overdue card and arms timers for the others. Never throws. */
  async sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    this.sweeping = (async () => {
      let pending: PendingApproval[];
      try {
        pending = this.deps.listPending();
      } catch {
        return;
      }
      for (const card of pending) {
        if (card.expiresAtMs === null) continue;
        if (card.expiresAtMs <= Date.now()) await this.settle(card.agentId, card.entryId);
        else this.schedule(card.agentId, card.entryId, card.expiresAtMs);
      }
    })();
    try {
      await this.sweeping;
    } finally {
      this.sweeping = null;
    }
  }

  private async settle(agentId: string, entryId: string): Promise<void> {
    this.forget(agentId, entryId);
    try {
      await this.deps.expire(agentId, entryId);
    } catch {
      // The card is gone or already settled: nothing is left to expire.
    }
  }
}

function keyOf(agentId: string, entryId: string): string {
  return `${agentId}\u0000${entryId}`;
}
