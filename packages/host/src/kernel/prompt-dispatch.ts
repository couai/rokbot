import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  classifyRunningTurnInterjection, formatPersonaStatusReply, isCancelOrRedirectToolMessage,
  isIndependentNewTaskHeuristic, isPureStopOnlyMessage, isStatusCheckMessage, isUnrelatedChatMessage,
  type SubagentRuntime, type TurnSteerController,
} from './engine/index.js';
import { inferBotProactivePersona } from './proactive.js';
import { admitPrompt, type SendPromptInput } from './prompt-admission.js';
import type { ModelRouter } from './router.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import { isUserVoiceHabitCandidate } from './turn-delivery.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { ExecuteTurn } from './turn-queue.js';
import type { WebhookDispatcher } from './webhooks.js';
import type { WorkerDelegation } from './worker-delegation.js';

interface PromptDispatchDeps {
  db: HostDatabase;
  bus: EventBus;
  router: ModelRouter;
  pendingWorkLedger: PendingWorkLedger;
  turns: TurnLifecycle;
  turnSteer: TurnSteerController;
  subagents: SubagentRuntime;
  onboardingInFlight: ReadonlySet<string>;
  pendingSidecars: Set<Promise<void>>;
  executeTurn: ExecuteTurn;
  cancelOnboarding: (agentId: string) => void;
  emitWebhookEvent: WebhookDispatcher['emitWebhookEvent'];
  interruptAgentRun: (agentId: string, opts: { discardSteers: boolean }) => void;
  syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
  dispatchWorkerTask: WorkerDelegation['dispatchWorkerTask'];
  appendReplyToPrompt: (agentId: string, text: string, replyTo?: string) => string;
  isDemoLlmMode: () => boolean;
  onUserTurnAdmitted?: (agentId: string) => void;
  runSidecarQuickReply: (agent: AgentRecord, userId: string, prompt: string, signal?: AbortSignal,
    liveStatusContext?: string, replyTo?: string, interjectionTargetId?: string) => Promise<boolean>;
}

/** Commit once, then notify subscribers and route the admitted work to exactly one owner. */
export function dispatchPrompt(deps: PromptDispatchDeps, input: SendPromptInput): { accepted: true } {
  const { response: responsePayload, dispatch } = admitPrompt(deps.db, deps.pendingWorkLedger, input);
  if (!dispatch) return responsePayload;
  const { agent, promptText, appended, createdUserEntry, updated, now, pending: { key: pendingWorkKey } } = dispatch;
  if (!isPureStopOnlyMessage(promptText)) {
    deps.onUserTurnAdmitted?.(input.agentId);
  }
  const finishAdmitted = () => deps.pendingWorkLedger.endTurn(pendingWorkKey);
  const generation = deps.turns.current(input.agentId);
  const admittedWhileActive = generation && !generation.signal.aborted;
  const lastAdmittedSeq = appended.reduce((max, entry) => (
    typeof entry.seq === 'number' && entry.seq > max ? entry.seq : max
  ), 0);
  const enqueueAdmitted = (regeneratedFromEntryId?: string) => {
    if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) return;
    // A sidecar may finish classifying after a stop, fresh start or rollback.
    // Prompts admitted *after* the seal always belong to the next generation.
    if (admittedWhileActive && generation.steeringDiscarded) return finishAdmitted();
    void deps.executeTurn(input.agentId, input.userId, promptText, regeneratedFromEntryId, {
      pendingWorkKey,
      ...(lastAdmittedSeq > 0 ? { targetUserSeq: lastAdmittedSeq } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.automationRun ? { automationRun: input.automationRun } : {}),
    });
  };
  const steerAdmitted = () => deps.turnSteer.trySteer(input.agentId, {
    text: promptText,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    entryId: createdUserEntry?.id,
    pendingWorkKey,
  });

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
  } else if (
    !agent.isGroup &&
    !input.attachmentPaths?.length &&
    promptText.trim().length > 0 &&
    deps.turns.current(input.agentId)?.state !== 'CANCELLING' &&
    (deps.turnSteer.isActive(input.agentId) || deps.subagents.hasRunningSubagents(input.agentId))
  ) {
    const mainActive = deps.turnSteer.isActive(input.agentId);
    const stillOwnsSlot = () => deps.turns.current(input.agentId) === generation &&
      !generation?.signal.aborted && deps.turnSteer.isActive(input.agentId);
    const runningWorkers = deps.subagents.listRunningSubagents(input.agentId);
    const isZhPrompt = /[\u4e00-\u9fff]/.test(promptText);

    const emitStatusReply = () => {
      if (!deps.db.db.open) return;
      const snap = deps.turnSteer.getTurnSnapshot(input.agentId, Date.now());
      const persona = inferBotProactivePersona({
        name: agent.name,
        title: agent.title,
        description: agent.description,
        instructions: agent.instructions,
        memoryProfile: deps.db.getAgentMemory(agent.id).content,
      });
      const statusText = formatPersonaStatusReply({
        snapshot: snap,
        runningWorkers: deps.subagents.listRunningSubagents(input.agentId).map((w) => ({
          elapsedMs: Math.max(0, Date.now() - w.startedAtMs),
        })),
        incomingText: promptText,
        archetype: persona.archetype,
      });
      const statusEntry = deps.db.appendTranscriptEntry(input.agentId, {
        kind: 'send-message',
        id: `status-${uuid().slice(0, 12)}`,
        replyTo: createdUserEntry?.id,
        streaming: false,
        message: { type: 'text', content: statusText },
        timestampMs: Date.now(),
      });
      finishAdmitted();
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: input.agentId, entry: statusEntry },
        { ownerUserId: agent.ownerUserId, agentId: input.agentId },
      );
    };

    const emitSteerAck = (kind: 'append' | 'abort-pivot', text: string) => {
      deps.bus.publish(
        'steer-ack',
        {
          agentId: input.agentId,
          ...(createdUserEntry?.id ? { entryId: createdUserEntry.id } : {}),
          kind,
          text,
          timestampMs: Date.now(),
        },
        { ownerUserId: agent.ownerUserId, agentId: input.agentId },
      );
    };

    const applyAbortAndPivot = () => {
      if (stillOwnsSlot()) {
        if (isPureStopOnlyMessage(promptText)) {
          finishAdmitted();
          deps.interruptAgentRun(input.agentId, { discardSteers: true });
          emitSteerAck('abort-pivot', isZhPrompt ? '已停止。' : 'Stopped.');
          return true;
        }
        steerAdmitted();
        deps.turnSteer.pivot(input.agentId);
        emitSteerAck(
          'abort-pivot',
          isZhPrompt ? '好的，正在中止当前步骤并切换…' : 'Got it — stopping the current step and pivoting…',
        );
        return true;
      }
      const liveNonVoiceWorkers = deps.subagents.listRunningForConversation(input.agentId, { excludeOrigin: 'voice' });
      if (liveNonVoiceWorkers.length > 0) {
        for (const w of liveNonVoiceWorkers) {
          deps.subagents.abortSubagent(w.id, 'user abort-and-pivot');
        }
        emitSteerAck(
          'abort-pivot',
          isZhPrompt ? '好的，我先停掉手头这步…' : 'Got it — stopping this step now…',
        );
        if (isPureStopOnlyMessage(promptText)) {
          finishAdmitted();
          deps.syncActiveProgress(input.agentId, { publish: true });
          if (!deps.subagents.hasRunningForConversation(input.agentId, { excludeOrigin: 'voice' })) {
            const settledRec = deps.db.updateAgentFields(input.agentId, { isRunning: false });
            if (settledRec) {
              deps.bus.publish(
                'agent-upserted',
                { activeAgentId: input.agentId, agent: deps.db.toAgentSummary(settledRec, false) },
                { ownerUserId: settledRec.ownerUserId, agentId: input.agentId },
              );
            }
          }
          return true;
        }
        // User included a pivot/new instruction (e.g. "停一下，改成查 B") — fall through to enqueue a new turn.
        return false;
      }
      return false;
    };

    // 0ms deterministic fast paths
    if (isStatusCheckMessage(promptText)) {
      emitStatusReply();
      return responsePayload;
    }
    if (isCancelOrRedirectToolMessage(promptText)) {
      if (applyAbortAndPivot()) return responsePayload;
    }

    if (mainActive) {
      const spawnParallelNewTask = () => {
        if (!deps.db.db.open) return;
        void deps.dispatchWorkerTask({
          parentAgentId: input.agentId,
          conversationAgentId: input.agentId,
          userId: input.userId,
          prompt: deps.appendReplyToPrompt(input.agentId, promptText, input.replyTo),
          subagentType: 'generalPurpose',
          fork: true,
          background: true,
        }).then((result) => {
          // The worker now owns its own pending record. Explicit refusal can
          // safely fall back to a queued turn. An uncertain launch cannot.
          if (result.ok) finishAdmitted();
          else if (deps.db.db.open && !deps.pendingWorkLedger.shuttingDown) enqueueAdmitted();
        }).catch(() => undefined);
        emitSteerAck(
          'append',
          isZhPrompt ? '已并行开始处理，完成后自动汇报' : 'Started in parallel — I will report back once finished',
        );
      };

      const hasDecisionGate =
        !deps.isDemoLlmMode() &&
        Boolean(deps.db.getModelConfigRow().config.scenarioRoutes?.decisionGate?.profileId);

      if (!hasDecisionGate) {
        if (isIndependentNewTaskHeuristic(promptText)) {
          spawnParallelNewTask();
          return responsePayload;
        }
        if (!deps.isDemoLlmMode() && isUnrelatedChatMessage(promptText)) {
          const sidePromise = (async () => {
            let ok = false;
            try {
              ok = await deps.runSidecarQuickReply(
                agent,
                input.userId,
                promptText,
                generation?.signal,
                undefined,
                input.replyTo,
                createdUserEntry?.id,
              );
            } catch {
              ok = false;
            }
            if (ok) return finishAdmitted();
            if (stillOwnsSlot()) {
              steerAdmitted();
              emitSteerAck('append', isZhPrompt ? '已收到，将在下一步处理' : 'Received — applying next step');
            } else {
              enqueueAdmitted(createdUserEntry?.id);
            }
          })();
          deps.pendingSidecars.add(sidePromise);
          void sidePromise.finally(() => deps.pendingSidecars.delete(sidePromise));
          return responsePayload;
        }
        const steerRes = steerAdmitted();
        if (steerRes.steered) {
          emitSteerAck('append', isZhPrompt ? '已收到，将在下一步处理' : 'Received — applying next step');
          return responsePayload;
        }
      } else {
        const snap = deps.turnSteer.getTurnSnapshot(input.agentId, Date.now());
        const activeTaskSummary = (() => {
          if (runningWorkers.length > 0 && runningWorkers[0]?.prompt) {
            return runningWorkers[0].prompt.slice(0, 300);
          }
          const recent = deps.db.getTranscriptTail(input.agentId, undefined, 16).entries;
          for (let ri = recent.length - 1; ri >= 0; ri--) {
            const e = recent[ri]!;
            if (
              e.kind === 'message' &&
              (e as { role?: string }).role === 'user' &&
              e.id !== createdUserEntry?.id
            ) {
              const c = String((e as { content?: string }).content ?? '').trim();
              if (c) return c.slice(0, 300);
            }
          }
          return undefined;
        })();
        const sidePromise = (async () => {
          try {
            const gate = await deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null);
            const cls = await classifyRunningTurnInterjection({
              incomingText: promptText,
              ...(activeTaskSummary ? { activeTaskSummary } : {}),
              activeToolName: snap?.activeTool?.toolName,
              decisionProvider: gate?.provider ?? null,
              timeoutMs: 1200,
              signal: generation?.signal,
            });
            if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) return;
            if (!stillOwnsSlot()) {
              enqueueAdmitted();
              return;
            }
            if (gate && cls.source === 'decision') {
              deps.router.recordDecisionLog({
                agentId: input.agentId,
                userId: input.userId,
                scenario: 'runningInterjection',
                providerId: gate.providerId,
                model: gate.model,
                ok: true,
                label: cls.kind,
                ...(cls.latencyMs !== undefined ? { latencyMs: cls.latencyMs } : {}),
                ...(cls.usage ? { usage: cls.usage } : {}),
              });
            }
            if (cls.kind === 'NEW_TASK') {
              spawnParallelNewTask();
              return;
            }
            if (cls.kind === 'STATUS_CHECK') {
              emitStatusReply();
              return;
            }
            if (cls.kind === 'ABORT_AND_PIVOT') {
              if (applyAbortAndPivot()) return;
            }
            if (cls.kind === 'UNRELATED_CHAT') {
              const ok = await deps.runSidecarQuickReply(
                agent,
                input.userId,
                promptText,
                generation?.signal,
                undefined,
                input.replyTo,
                createdUserEntry?.id,
              );
              if (ok) return finishAdmitted();
            }
            if (stillOwnsSlot()) {
              steerAdmitted();
              emitSteerAck('append', isZhPrompt ? '已收到，将在下一步处理' : 'Received — applying next step');
              return;
            }
            if (!deps.db.db.open) return;
            enqueueAdmitted();
          } catch {
            if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) return;
            if (stillOwnsSlot() && steerAdmitted().steered) {
              emitSteerAck('append', isZhPrompt ? '已收到，将在下一步处理' : 'Received — applying next step');
            } else enqueueAdmitted();
          }
        })();
        deps.pendingSidecars.add(sidePromise);
        void sidePromise.finally(() => deps.pendingSidecars.delete(sidePromise));
        return responsePayload;
      }
    }
  }

  enqueueAdmitted();
  return responsePayload;
}
