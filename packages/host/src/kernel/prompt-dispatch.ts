import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import type { TurnSteerController } from './engine/index.js';
import { admitPrompt, type SendPromptInput } from './prompt-admission.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import { isUserVoiceHabitCandidate } from './turn-delivery.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { ExecuteTurn } from './turn-queue.js';
import type { WebhookDispatcher } from './webhooks.js';

interface PromptDispatchDeps {
  db: HostDatabase;
  bus: EventBus;
  pendingWorkLedger: PendingWorkLedger;
  turns: TurnLifecycle;
  turnSteer: TurnSteerController;
  onboardingInFlight: ReadonlySet<string>;
  executeTurn: ExecuteTurn;
  cancelOnboarding: (agentId: string) => void;
  emitWebhookEvent: WebhookDispatcher['emitWebhookEvent'];
  onUserTurnAdmitted?: (agentId: string) => void;
}

/**
 * Commit once, publish notifications, and always route the prompt to the real LLM.
 * If a 1:1 turn is currently active, enqueue the new turn first (no `isRunning` flicker)
 * and ask the active turn to yield into a background worker so the main thread replies promptly.
 */
export function dispatchPrompt(deps: PromptDispatchDeps, input: SendPromptInput): { accepted: true; entries?: TolerantTranscriptEntry[] } {
  const { response: responsePayload, dispatch } = admitPrompt(deps.db, deps.pendingWorkLedger, input);
  if (!dispatch) return responsePayload;
  const { agent, promptText, appended, createdUserEntry, updated, now, pending: { key: pendingWorkKey } } = dispatch;
  deps.onUserTurnAdmitted?.(input.agentId);
  const finishAdmitted = () => deps.pendingWorkLedger.endTurn(pendingWorkKey);
  const generation = deps.turns.current(input.agentId);
  const admittedWhileActive = generation && !generation.signal.aborted;
  const lastAdmittedSeq = appended.reduce((max, entry) => (
    typeof entry.seq === 'number' && entry.seq > max ? entry.seq : max
  ), 0);
  const enqueueAdmitted = (regeneratedFromEntryId?: string) => {
    if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) {
      deps.pendingWorkLedger.endTurn(pendingWorkKey, {
        interrupted: true,
        reason: 'host-stop-queued',
      });
      return;
    }
    // Prompts admitted *after* a discarding seal always belong to the next generation.
    if (admittedWhileActive && generation.steeringDiscarded) return finishAdmitted();
    void deps.executeTurn(input.agentId, input.userId, promptText, regeneratedFromEntryId, {
      pendingWorkKey,
      priority: input.role === 'automation' ? 'background' : 'user',
      ...(lastAdmittedSeq > 0 ? { targetUserSeq: lastAdmittedSeq } : {}),
      ...(createdUserEntry?.id ? { targetUserEntryId: createdUserEntry.id } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.automationRun ? { automationRun: input.automationRun } : {}),
    });
  };

  // A failed subscriber or optional habit write cannot strand a committed
  // acknowledgement. Its retry would correctly deduplicate without dispatch.
  try {
    for (const entry of appended) {
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: input.agentId, entry },
        { ownerUserId: agent.ownerUserId, agentId: agent.id },
      );
    }

    if (updated) {
      deps.bus.publish(
        'agent-upserted',
        { activeAgentId: input.agentId, agent: deps.db.toAgentSummary(updated, false) },
        { ownerUserId: updated.ownerUserId, agentId: updated.id },
      );
    }

    if (createdUserEntry) {
      deps.emitWebhookEvent(input.agentId, 'message.created', {
        agentId: input.agentId,
        userId: input.userId,
        entryId: createdUserEntry.id,
        role: 'user',
        content: promptText.slice(0, 2000),
        timestampMs: createdUserEntry.timestampMs ?? now,
      });
    }

    if (input.recordHabit !== false && isUserVoiceHabitCandidate(promptText)) {
      const sugCfg = deps.db.getJsonScope<{ learningEnabled?: boolean }>(`suggestions:${input.userId}`, {
        learningEnabled: true,
      });
      if (sugCfg.learningEnabled !== false) {
        deps.db.recordSuggestionHabit(input.userId, input.agentId, promptText, 'send');
      }
    }
  } catch (err) {
    console.warn('[rokbot-host] post-admission notification failed', err instanceof Error ? err.name : 'unknown');
  }

  if (deps.onboardingInFlight.has(input.agentId)) {
    deps.cancelOnboarding(input.agentId);
    enqueueAdmitted();
    return responsePayload;
  }

  enqueueAdmitted();
  if (
    !agent.isGroup &&
    promptText.trim().length > 0 &&
    deps.turns.current(input.agentId)?.state !== 'CANCELLING' &&
    deps.turnSteer.isActive(input.agentId)
  ) {
    deps.turnSteer.requestYield(input.agentId);
  }
  return responsePayload;
}
