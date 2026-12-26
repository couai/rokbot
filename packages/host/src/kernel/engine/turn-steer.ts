/**
 * Mid-turn user steering and idle model-sample preemption controller.
 *
 * Mirrors Cursor's `contextInjectionSignal` + `createIdleModelSamplePreempter`:
 * when a user sends a follow-up message while a bot turn is already running,
 * it is queued onto the active turn; if the current model step has not emitted
 * visible output (`text` or `tool-call`) yet, the idle sample is preempted cleanly
 * so the new instruction is picked up immediately instead of waiting for turn end.
 */

import type { DecisionProvider } from '../providers/decision.js';

export interface SteerMessage {
  text: string;
  entryId?: string;
  atMs: number;
}

export interface TurnSteerHandle {
  readonly id: symbol;
}

interface ActiveTurnSlot {
  handle: TurnSteerHandle;
  queue: SteerMessage[];
  preemptIdleSample?: () => boolean;
}

export class TurnSteerController {
  private readonly slots = new Map<string, ActiveTurnSlot>();

  registerTurn(agentId: string): TurnSteerHandle {
    const handle: TurnSteerHandle = { id: Symbol(`steer:${agentId}`) };
    this.slots.set(agentId, { handle, queue: [] });
    return handle;
  }

  /** Unregister only if `handle` owns the current slot. Returns any undrained steered messages. */
  unregisterTurn(agentId: string, handle: TurnSteerHandle): SteerMessage[] {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return [];
    this.slots.delete(agentId);
    return slot.queue.splice(0);
  }

  isActive(agentId: string): boolean {
    return this.slots.has(agentId);
  }

  setIdleSamplePreempter(
    agentId: string,
    handle: TurnSteerHandle,
    preempter: (() => boolean) | undefined,
  ): void {
    const slot = this.slots.get(agentId);
    if (!slot || slot.handle.id !== handle.id) return;
    slot.preemptIdleSample = preempter;
  }

  /** Enqueue a steer onto an active turn and preempt any idle model sample if possible. */
  trySteer(
    agentId: string,
    msg: { text: string; entryId?: string },
  ): { steered: boolean; preemptedIdleSample: boolean } {
    const slot = this.slots.get(agentId);
    if (!slot) return { steered: false, preemptedIdleSample: false };
    slot.queue.push({
      text: msg.text,
      ...(msg.entryId ? { entryId: msg.entryId } : {}),
      atMs: Date.now(),
    });
    let preemptedIdleSample = false;
    if (slot.preemptIdleSample) {
      try {
        preemptedIdleSample = slot.preemptIdleSample();
      } catch {
        preemptedIdleSample = false;
      }
    }
    return { steered: true, preemptedIdleSample };
  }

  drain(agentId: string, handle?: TurnSteerHandle): SteerMessage[] {
    const slot = this.slots.get(agentId);
    if (!slot) return [];
    if (handle && slot.handle.id !== handle.id) return [];
    return slot.queue.splice(0);
  }

  hasPending(agentId: string): boolean {
    const slot = this.slots.get(agentId);
    return Boolean(slot && slot.queue.length > 0);
  }
}

export type MidTurnSteerDecision = 'INTERRUPT_STEER' | 'QUEUE_NEXT_TURN';

/**
 * Fail-safe mid-turn intent classifier: determines whether an incoming user message
 * during an active turn should interrupt/steer the running step or queue as the next turn.
 * Content-safety-only moderation models are skipped and errors return `null`.
 */
export async function decideMidTurnSteerIntent(
  provider: DecisionProvider,
  params: {
    activeTurnSummary: string;
    incomingMessage: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ decision: MidTurnSteerDecision | null; latencyMs?: number }> {
  if (provider.kind === 'openai-moderation') {
    return { decision: null };
  }
  try {
    const res = await provider.decide({
      instruction:
        'A bot is currently executing an active turn. Decide whether the incoming user message should steer the active turn immediately (INTERRUPT_STEER: correction, stop, constraint, clarification for the current task) or wait as a separate follow-up turn (QUEUE_NEXT_TURN: unrelated new request). Reply with exactly one label.',
      input: `Active turn:\n${params.activeTurnSummary.slice(0, 1200)}\n\nIncoming user message:\n${params.incomingMessage.slice(0, 1200)}`,
      candidates: ['INTERRUPT_STEER', 'QUEUE_NEXT_TURN'],
      timeoutMs: params.timeoutMs ?? 1500,
      signal: params.signal,
    });
    const decision =
      res.label === 'INTERRUPT_STEER' || res.label === 'QUEUE_NEXT_TURN' ? res.label : null;
    return { decision, latencyMs: res.latencyMs };
  } catch {
    return { decision: null };
  }
}
