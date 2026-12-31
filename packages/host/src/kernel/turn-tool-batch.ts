import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import { uuid } from '../util/ids.js';
import { classifyAutoReviewAction, type AutoReviewCacheEntry } from './auto-review.js';
import type { ChatHistory } from './chat-history.js';
import {
  awaitToolCallTurn, DeferredInteractionPauseError, executeToolBatch, formatSemanticToolStep, recordToolCallOrder,
  summarizeTaskIntent, summarizeToolDetail, ToolJournalPersistenceError, withToolExecutionTimeoutSuspended,
  type ExecutedToolOutcome, type ToolBatchResult, type ToolBatchStepResult,
  type ToolExecutionJournal, type ToolSpillStore, type ToolTimeoutSuspension, type TurnStateHandle,
  type TurnSteerController, type TurnSteerHandle, type TurnVerificationTracker, type WorkingStateProjector,
} from './engine/index.js';
import type { ChatMessage, ToolCall } from './providers/types.js';
import type { ModelRouter } from './router.js';
import {
  buildActionSignature,
  computeAutomationApprovalExpiresAtMs,
  isReadOnlyBoxCommand,
  type ToolExecutionResult,
} from './tools.js';
import { isToolDeniedByRolePolicy } from './tools/role-policy.js';
import {
  capToolResultContent, capToolResultContentAsync, journalFailure, journaledToolResult, interruptedToolReceipt,
  type ToolResultCompressor, type ToolResultPublisher,
} from './tool-results.js';
import type { TurnAttachments, VisionFrame } from './turn-attachments.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnDelivery } from './turn-delivery.js';
import type { TurnGeneration } from './turn-lifecycle.js';
import type { StepTools } from './turn-step-tools.js';
import { pathAccessApprovalReview } from './path-access-approval.js';
import {
  pauseToolBatch, type PendingApproval, type ReviewMetadata, type ToolInteraction, type ToolPauseDeps,
} from './turn-tool-pause.js';

export interface TurnToolBatchDeps extends ToolPauseDeps {
  boxManager: BoxManager;
  connectors?: ConnectorsManager;
  router: ModelRouter;
  autoReviewCache: Map<string, AutoReviewCacheEntry>;
  toolJournal: ToolExecutionJournal;
  turnSteer: TurnSteerController;
  history: ChatHistory;
  pendingWorkLedger: PendingWorkLedger;
  results: ToolResultPublisher;
  publishToolArtifacts: ToolResultPublisher['publishToolArtifacts'];
  prewarmHeicForToolResult?: TurnAttachments['prewarmHeicForToolResult'];
  collectVisionFrames: TurnAttachments['collectVisionFrames'];
  toolSpills: ToolSpillStore;
  /** Optional model-backed compression for tool output above the semantic threshold. */
  compressToolResult?: ToolResultCompressor;
  workingState: WorkingStateProjector;
}

interface ToolStep extends ToolInteraction {
  turn: TurnGeneration;
  stepSignal: AbortSignal;
  turnState: TurnStateHandle;
  steerHandle: TurnSteerHandle | null;
  turnTaskIntent: string;
  pendingWorkKey?: string;
  toolCallCount: number;
  messages: ChatMessage[];
  toolCalls: ToolCall[];
  stepTools: StepTools;
  timeoutSuspension: ToolTimeoutSuspension;
  delivery: TurnDelivery;
  verificationTracker: TurnVerificationTracker;
  onActivateDeferredTools?: (names: string[]) => void;
}

type ToolOutcomePayload =
  | {
      kind: 'executed';
      tcEntry: TolerantTranscriptEntry;
      execRes: ToolExecutionResult;
    }
  | {
      kind: 'blocked';
      reason: string;
      output?: Record<string, unknown>;
    };

export type TurnToolResult = ToolBatchResult<ToolOutcomePayload>;

type LiveGroupToolEntry = {
  ownerTag: string;
  stepIndex: number;
  toolName: string;
  detail?: string;
  title: string;
  semanticLabel: string;
  startedAtMs: number;
};

// Keyed on shared HostDatabase instance so per-speaker deps wrappers share concurrent group state
const ACTIVE_GROUP_TOOL_BATCHES = new WeakMap<object, Map<string, Map<string, LiveGroupToolEntry>>>();

function getGroupBatchesForDb(db: object): Map<string, Map<string, LiveGroupToolEntry>> {
  let map = ACTIVE_GROUP_TOOL_BATCHES.get(db);
  if (!map) {
    map = new Map();
    ACTIVE_GROUP_TOOL_BATCHES.set(db, map);
  }
  return map;
}

/**
 * One assistant batch. Keep the generation wait in the caller's try/finally:
 * a pivot can release that wait while a non-cooperative tool is still settling.
 * Every late callback checks both generation ownership and the composed step signal.
 */
export function createTurnToolBatch(deps: TurnToolBatchDeps, step: ToolStep) {
  const {
    conversation, speaker, requestId, userId, author, turn, stepSignal, turnState, steerHandle, turnTaskIntent,
    pendingWorkKey, messages, toolCalls, stepTools, timeoutSuspension,
    delivery, verificationTracker,
  } = step;
  const convId = conversation.id;
  const groupOwner = author ? { groupSpeakerId: author.id } : {};
  const { signal } = turn;
  const visionFrames: VisionFrame[] = [];
  const pendingApprovalMetaById = new Map<string, PendingApproval>();
  const journalTurnId = `${requestId}:step-${turnState.stepIndex}`;
  const batchPosition = (tc: ToolCall) => toolCalls.length > 1
    ? { toolBatchId: journalTurnId, toolBatchIndex: toolCalls.indexOf(tc) }
    : {};
  const releaseOrder = recordToolCallOrder(
    toolCalls.map((tc) => ({ toolCallId: tc.id, toolName: tc.name })),
  );
  const toolOutcomeOkById = new Map<string, boolean>();
  const toolOutcomeRawById = new Map<string, Record<string, unknown>>();
  const toolMessageStart = messages.length;
  const openCalls = new Map<string, TolerantTranscriptEntry>();
  const assertStepLive = () => {
    turn.assertLive();
    stepSignal.throwIfAborted();
  };

  const groupBatches = getGroupBatchesForDb(deps.db as object);
  const batchOwnerTag = `batch:${speaker.id}:${requestId}:${turnState.stepIndex}`;

  function clearGroupCallEntries(removedKeys: ReadonlySet<string>): void {
    if (steerHandle || !deps.db.db.open || removedKeys.size === 0) return;
    const convMap = groupBatches.get(convId);
    let removedAny = false;
    if (convMap) {
      for (const k of removedKeys) {
        if (convMap.delete(k)) removedAny = true;
      }
      if (convMap.size === 0) groupBatches.delete(convId);
    }
    const remainingSibling = convMap && convMap.size > 0
      ? Array.from(convMap.values()).pop()
      : undefined;
    const cur = deps.db.getAgentRecord(convId);
    const curAp =
      cur?.activeProgress && typeof cur.activeProgress === 'object'
        ? (cur.activeProgress as Record<string, unknown>)
        : null;
    const curLive = curAp?.liveStep as { ownerTag?: unknown } | undefined;
    const curOwnerTag = typeof curLive?.ownerTag === 'string' ? curLive.ownerTag : '';
    const ownedCurrent = curOwnerTag ? removedKeys.has(curOwnerTag) : false;
    if (!removedAny && !ownedCurrent) return;
    if (remainingSibling) {
      if (curAp && (ownedCurrent || !curLive)) {
        const promotedAp = {
          ...curAp,
          currentStep: remainingSibling.semanticLabel,
          liveStep: {
            ownerTag: remainingSibling.ownerTag,
            stepIndex: remainingSibling.stepIndex,
            toolName: remainingSibling.toolName,
            ...(remainingSibling.detail ? { detail: remainingSibling.detail } : {}),
            startedAtMs: remainingSibling.startedAtMs,
          },
        };
        deps.db.updateAgentFields(convId, { activeProgress: promotedAp });
        const recomputed = deps.db.recomputeActiveProgress(convId);
        const latest = deps.db.getAgentRecord(convId);
        if (latest && recomputed !== undefined) {
          deps.bus.publish(
            'agent-upserted',
            { agent: deps.db.toAgentSummary(latest, false) },
            { ownerUserId: conversation.ownerUserId, agentId: convId },
          );
        }
      }
    } else if (ownedCurrent && curAp) {
      const cleaned = { ...curAp };
      delete cleaned.liveStep;
      deps.db.updateAgentFields(convId, { activeProgress: cleaned });
      deps.db.recomputeActiveProgress(convId);
      const latest = deps.db.getAgentRecord(convId);
      if (latest) {
        deps.bus.publish(
          'agent-upserted',
          { agent: deps.db.toAgentSummary(latest, false) },
          { ownerUserId: conversation.ownerUserId, agentId: convId },
        );
      }
    }
  }

  function publishActiveProgress(tc: ToolCall, toolDetail: string, semanticLabel: string): void {
    const curForProg = deps.db.getAgentRecord(convId);
    if (curForProg?.isRunning) {
      const prevAp =
        curForProg.activeProgress && typeof curForProg.activeProgress === 'object'
          ? (curForProg.activeProgress as Record<string, unknown>)
          : {};
      const runningWorkers = (deps.db.getLiveWorkersForAgent?.(convId) ?? []).length;
      const runningJobs = (deps.db.getLiveBackgroundJobsForAgent?.(convId) ?? []).filter(
        (j) => j.status === 'running',
      ).length;
      const hasBg = runningWorkers + runningJobs > 0;
      const prevKind = typeof prevAp.kind === 'string' ? prevAp.kind : undefined;
      const nextKind =
        prevKind === 'needs_you' || prevKind === 'workers' || prevKind === 'goal'
          ? prevKind
          : hasBg
            ? 'workers'
            : 'live_step';
      const GENERIC_TITLES = new Set([
        'Working',
        '处理中',
        '执行操作',
        '执行命令',
        '运行脚本',
        '分析与处理数据',
      ]);
      const prevTitle = typeof prevAp.title === 'string' ? prevAp.title.trim() : '';
      const resolvedTitle =
        (prevAp.goalStatus === 'active' &&
        typeof prevAp.goalObjective === 'string' &&
        prevAp.goalObjective.trim()
          ? summarizeTaskIntent(prevAp.goalObjective, 44) || prevAp.goalObjective.trim()
          : '') ||
        ((prevAp.planStatus === 'planning' || prevAp.planStatus === 'awaiting_approval') &&
        typeof prevAp.planTitle === 'string' &&
        prevAp.planTitle.trim()
          ? prevAp.planTitle.trim()
          : '') ||
        turnTaskIntent ||
        (prevTitle && !GENERIC_TITLES.has(prevTitle) ? prevTitle : '') ||
        semanticLabel;
      const callKey = `${batchOwnerTag}:${tc.id}`;
      const nextLiveStep = {
        ...(!steerHandle ? { ownerTag: callKey } : {}),
        stepIndex: turnState.stepIndex + 1,
        toolName: tc.name,
        ...(toolDetail ? { detail: toolDetail } : {}),
        startedAtMs: Date.now(),
      };
      if (!steerHandle) {
        let convMap = groupBatches.get(convId);
        if (!convMap) {
          convMap = new Map();
          groupBatches.set(convId, convMap);
        }
        convMap.set(callKey, {
          ownerTag: callKey,
          stepIndex: nextLiveStep.stepIndex,
          toolName: tc.name,
          ...(toolDetail ? { detail: toolDetail } : {}),
          title: resolvedTitle,
          semanticLabel,
          startedAtMs: nextLiveStep.startedAtMs,
        });
      }
      const nextAp = {
        ...prevAp,
        phase: prevKind === 'needs_you' ? 'blocked' : 'working',
        kind: nextKind,
        lane: hasBg ? 'hybrid' : 'main',
        runningWorkers,
        ...(runningJobs > 0 ? { runningJobs } : {}),
        title: resolvedTitle,
        currentStep: semanticLabel,
        summary: resolvedTitle || semanticLabel,
        liveStep: nextLiveStep,
      };
      const updatedProg = deps.db.updateAgentFields(convId, { activeProgress: nextAp });
      if (updatedProg) {
        deps.bus.publish(
          'agent-upserted',
          { agent: deps.db.toAgentSummary(updatedProg, false) },
          { ownerUserId: conversation.ownerUserId, agentId: convId },
        );
      }
    }
  }

  async function executeOne(tc: ToolCall): Promise<ToolBatchStepResult<ToolOutcomePayload>> {
    assertStepLive();
    const doneOrder = await awaitToolCallTurn(tc.id, stepSignal);
    try {
      assertStepLive();
      if (tc.name === 'emit_user_form' || tc.name === 'emit_widget') {
        return { status: 'paused', kind: tc.name === 'emit_widget' ? 'widget' : 'user-form' };
      }

      if (isToolDeniedByRolePolicy(tc.name, step.role, step.automationRun, tc.arguments)) {
        const denyReason = 'Tool not available in automation runs';
        deps.connectors?.recordAudit({
          agentId: speaker.id,
          requestId,
          toolName: tc.name,
          command: JSON.stringify(tc.arguments),
          decision: 'deny',
          reason: `${denyReason} (role policy)`,
        });
        deps.db.recordSecurityAudit({
          eventType: 'automation.tool_denied',
          actorUserId: userId,
          targetId: speaker.id,
          outcome: 'deny',
          detail: {
            toolName: tc.name,
            requestId,
            automationId: step.automationRun?.automationId ?? null,
            automationName: step.automationRun?.automationName ?? null,
          },
        });
        return {
          status: 'completed',
          outcome: {
            toolCall: tc,
            index: 0,
            result: {
              kind: 'blocked',
              reason: denyReason,
              output: { error: denyReason, blockedByRolePolicy: true },
            },
            isError: true,
            classification: 'permission',
          },
        };
      }

      let review = stepTools.checkAutoReview(tc);
      let reviewMeta: ReviewMetadata | undefined;
      const isWorkspaceDirChange =
        (tc.name === 'CreateAgent' || tc.name === 'UpdateAgent') &&
        Object.prototype.hasOwnProperty.call(tc.arguments, 'workspaceDir') &&
        tc.arguments.workspaceDir !== undefined;
      const automationRun = step.automationRun;
      const unattendedPolicy = automationRun?.unattendedPolicy ?? 'ask';
      if (
        review.required &&
        !review.blocked &&
        automationRun &&
        tc.name !== 'request_approval' &&
        !isWorkspaceDirChange
      ) {
        if (unattendedPolicy === 'allow-read-only') {
          const isReadOnlyCall =
            stepTools.isReadOnly(tc) ||
            ((tc.name === 'box_exec' || tc.name === 'await_shell') &&
              isReadOnlyBoxCommand(String(tc.arguments?.command ?? '')));
          if (isReadOnlyCall) {
            review = { ...review, required: false };
            deps.connectors?.recordAudit({
              agentId: speaker.id,
              requestId,
              toolName: tc.name,
              command: JSON.stringify(tc.arguments),
              decision: 'allow',
              reason: `Allowed by routine unattendedPolicy (allow-read-only: ${automationRun.automationName})`,
            });
          }
        } else if (unattendedPolicy === 'allow-all') {
          review = { ...review, required: false };
          deps.connectors?.recordAudit({
            agentId: speaker.id,
            requestId,
            toolName: tc.name,
            command: JSON.stringify(tc.arguments),
            decision: 'allow',
            reason: `Allowed by routine unattendedPolicy (allow-all: ${automationRun.automationName})`,
          });
        }
      }
      const isReadOnlyBoxGui =
        tc.name === 'box_gui_action' &&
        !Array.isArray(tc.arguments?.actions) &&
        ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(tc.arguments?.action ?? ''));
      if (
        !review.required &&
        !review.blocked &&
        (tc.name === 'box_exec' ||
          tc.name === 'await_shell' ||
          tc.name === 'box_write_file' ||
          tc.name === 'box_edit_file' || tc.name === 'box_apply_edits' ||
          (tc.name === 'box_gui_action' && !isReadOnlyBoxGui))
      ) {
        const llmReview = await withToolExecutionTimeoutSuspended(timeoutSuspension, () =>
          classifyAutoReviewAction({
            db: deps.db,
            connectors: deps.connectors,
            router: deps.router,
            agentId: speaker.id,
            userId,
            toolName: tc.name,
            args: tc.arguments,
            cache: deps.autoReviewCache,
          }),
        );
        assertStepLive();
        if (llmReview.decision === 'block') {
          review = {
            required: false,
            blocked: true,
            approvalType: 'auto-review-approval',
            actionSignature: '',
            reason: llmReview.reason,
          };
        } else if (llmReview.source === 'heuristic' || llmReview.source === 'llm') {
          review = {
            required: llmReview.decision === 'ask',
            blocked: false,
            approvalType: 'auto-review-approval',
            actionSignature: buildActionSignature(tc.name, tc.arguments),
            reason: llmReview.reason,
          };
          reviewMeta = {
            ...(llmReview.blockedEffect ? { blockedEffect: llmReview.blockedEffect } : {}),
            ...(llmReview.actionDescription ? { actionDescription: llmReview.actionDescription } : {}),
            ...(llmReview.proposedAllowRule ? { proposedAllowRule: llmReview.proposedAllowRule } : {}),
            ...(llmReview.proposedAllowRuleReplaces
              ? { proposedAllowRuleReplaces: llmReview.proposedAllowRuleReplaces }
              : {}),
            ...(llmReview.appliedRules && llmReview.appliedRules.length > 0
              ? { appliedRules: llmReview.appliedRules }
              : {}),
          };
        }
      }

      // Path-access approval runs AFTER auto-review, so a blocked/high-risk
      // command can never be downgraded to a plain path-access prompt.
      if (!review.required && !review.blocked) {
        const pathReview = pathAccessApprovalReview(deps, speaker.id, userId, tc.name, tc.arguments);
        if (pathReview) review = pathReview;
      }

      if (review.blocked) {
        return {
          status: 'completed',
          outcome: {
            toolCall: tc,
            index: 0,
            result: { kind: 'blocked', reason: review.reason ?? 'Blocked' },
            isError: true,
            classification: 'permission',
          },
        };
      }

      if (review.required) {
        if (step.approvalExpiredFallback || automationRun?.unattendedPolicy === 'skip') {
          const skipReason = step.approvalExpiredFallback
            ? `Approval already expired during routine "${automationRun?.automationName ?? 'Routine'}"; skipping "${tc.name}" without re-prompting.`
            : `Approval required for "${tc.name}", skipped under unattended automation policy (unattendedPolicy="skip", routine: "${automationRun!.automationName}").`;
          return {
            status: 'completed',
            outcome: {
              toolCall: tc,
              index: 0,
              result: {
                kind: 'blocked',
                reason: skipReason,
                output: {
                  error: skipReason,
                  skippedByUnattendedPolicy: !step.approvalExpiredFallback,
                  approvalExpiredFallback: Boolean(step.approvalExpiredFallback),
                  requiresApproval: true,
                  routineName: automationRun?.automationName,
                  originalReason: review.reason ?? 'Requires approval',
                },
              },
              isError: true,
              classification: 'permission',
            },
          };
        }
        if (!stepTools.isReadOnly(tc)) {
          try {
            const prior = await deps.toolJournal.run({
              conversationId: convId,
              turnId: journalTurnId,
              toolCallId: tc.id,
              toolName: tc.name,
              args: tc.arguments,
              isDeferred: (e) => e instanceof DeferredInteractionPauseError,
              execute: async () => {
                throw new DeferredInteractionPauseError({
                  kind: 'approval', pausedToolCallId: tc.id,
                });
              },
            });
            if (prior.status === 'unknown') {
              return {
                status: 'completed',
                outcome: {
                  toolCall: tc, index: 0, isError: true, classification: 'unknown',
                  result: { kind: 'blocked', reason: prior.value.message, output: {
                    error: prior.value.message, executionStatus: 'unknown', automaticReplayBlocked: true,
                  } },
                },
              };
            }
          } catch (err) {
            if (err instanceof ToolJournalPersistenceError) {
              return {
                status: 'completed',
                outcome: {
                  toolCall: tc, index: 0, isError: true, classification: 'environment',
                  result: { kind: 'blocked', reason: err.message, output: journalFailure(err) },
                },
              };
            }
            if (!(err instanceof DeferredInteractionPauseError)) throw err;
          }
        }
        assertStepLive();
        const now = Date.now();
        pendingApprovalMetaById.set(tc.id, {
          cardId: `apr-${uuid().slice(0, 12)}`,
          tc,
          approvalType: review.approvalType,
          actionSignature: review.actionSignature,
          reason: review.reason ?? String(tc.arguments.reason ?? ''),
          expiresAtMs: computeAutomationApprovalExpiresAtMs(now, automationRun),
          now,
          ...(reviewMeta ?? {}),
        });
        return { status: 'paused', kind: 'approval' };
      }

      const tcEntry = deps.db.appendTranscriptEntry(convId, {
        kind: 'tool-call',
        ...groupOwner,
        id: `tc-${uuid().slice(0, 12)}`,
        toolCallId: tc.id,
        ...batchPosition(tc),
        name: tc.name,
        input: tc.arguments,
        status: 'running',
        requestId,
        timestampMs: Date.now(),
      });
      openCalls.set(tc.id, tcEntry);
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: tcEntry },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      assertStepLive();

      const toolAbort = new AbortController();
      const onStepAbort = () => {
        if (!toolAbort.signal.aborted) {
          toolAbort.abort(stepSignal.reason);
        }
      };
      if (stepSignal.aborted) {
        onStepAbort();
      } else {
        stepSignal.addEventListener('abort', onStepAbort, { once: true });
      }
      const toolDetail = summarizeToolDetail(tc.name, tc.arguments);
      const semanticLabel = formatSemanticToolStep(tc.name, undefined, 'zh');
      if (steerHandle) {
        deps.turnSteer.setActiveTool(convId, steerHandle, {
          toolCallId: tc.id,
          toolName: tc.name,
          detail: toolDetail,
          label: semanticLabel,
          startedAtMs: Date.now(),
          stepIndex: turnState.stepIndex + 1,
          cancel: () => {
            if (toolAbort.signal.aborted) return false;
            toolAbort.abort(new Error('Interrupted by user mid-turn directive'));
            return true;
          },
        });
      }
      publishActiveProgress(tc, toolDetail, semanticLabel);

      let execRes: ToolExecutionResult;
      try {
        assertStepLive();
        if (!stepTools.isReadOnly(tc)) {
          execRes = await journaledToolResult(deps.toolJournal.run<ToolExecutionResult>({
            conversationId: convId,
            turnId: journalTurnId,
            toolCallId: tc.id,
            toolName: tc.name,
            args: tc.arguments,
            signal: toolAbort.signal,
            execute: () => stepTools.executeApproved(tc, toolAbort.signal),
          }), () => toolAbort.signal.aborted && !signal.aborted && !stepSignal.aborted);
        } else {
          execRes = await stepTools.read(tc, toolAbort.signal);
        }
      } catch (err) {
        if (toolAbort.signal.aborted && !signal.aborted && !stepSignal.aborted) {
          execRes = {
            output: {
              ok: false,
              cancelledByUserSteer: true,
              error:
                'This tool call was interrupted immediately because the user sent a stop/redirect directive. Read the user message next and adjust your approach.',
            },
            isError: true,
          };
        } else if (
          (err instanceof Error && err.name === 'AbortError') ||
          err instanceof DeferredInteractionPauseError
        ) {
          throw err;
        } else {
          execRes = {
            output: {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            isError: true,
          };
        }
      } finally {
        stepSignal.removeEventListener('abort', onStepAbort);
        if (steerHandle) {
          deps.turnSteer.clearActiveTool(convId, steerHandle, tc.id);
        } else {
          clearGroupCallEntries(new Set([`${batchOwnerTag}:${tc.id}`]));
        }
      }
      return {
        status: 'completed',
        outcome: {
          toolCall: tc,
          index: 0,
          result: { kind: 'executed', tcEntry, execRes },
          isError: Boolean(execRes.isError),
          classification: execRes.isError ? 'unknown' : 'none',
        },
      };
    } finally {
      doneOrder();
    }
  }

  async function onOutcome(outcome: ExecutedToolOutcome<ToolOutcomePayload>): Promise<void> {
    assertStepLive();
    const tc = outcome.toolCall;
    if (outcome.result.kind === 'blocked') {
      const tcEntry = deps.db.appendTranscriptEntry(convId, {
        kind: 'tool-call',
        ...groupOwner,
        id: `tc-${uuid().slice(0, 12)}`,
        toolCallId: tc.id,
        ...batchPosition(tc),
        name: tc.name,
        input: tc.arguments,
        status: 'error',
        requestId,
        timestampMs: Date.now(),
      });
      const trEntry = deps.db.appendTranscriptEntry(convId, {
        kind: 'tool-result',
        ...groupOwner,
        id: `tr-${uuid().slice(0, 12)}`,
        toolCallId: tc.id,
        output: outcome.result.output ?? { error: outcome.result.reason },
        isError: true,
        requestId,
        timestampMs: Date.now(),
      });
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: tcEntry },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: trEntry },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: capToolResultContent(outcome.result.output ?? { error: outcome.result.reason }),
        isError: true,
      });
      return;
    }

    const { tcEntry, execRes } = outcome.result;
    toolOutcomeOkById.set(tc.id, !execRes.isError);
    if (execRes.output && typeof execRes.output === 'object' && !Array.isArray(execRes.output)) {
      toolOutcomeRawById.set(tc.id, execRes.output as Record<string, unknown>);
    }
    const tcDone = deps.db.updateTranscriptEntry(convId, {
      ...tcEntry,
      status: execRes.isError ? 'error' : 'done',
    });
    const trEntry = deps.db.appendTranscriptEntry(convId, {
      kind: 'tool-result',
      ...groupOwner,
      id: `tr-${uuid().slice(0, 12)}`,
      toolCallId: tc.id,
      output: execRes.output as Record<string, unknown>,
      isError: Boolean(execRes.isError),
      requestId,
      timestampMs: Date.now(),
    });
    if (tc.name === 'ToolSearch' && !execRes.isError) {
      const names = toolOutcomeRawById.get(tc.id)?.activated;
      if (Array.isArray(names)) {
        if (step.onActivateDeferredTools) {
          step.onActivateDeferredTools(names);
        } else {
          deps.history.activateDeferredTools(convId, names, speaker.id !== convId ? speaker.id : undefined);
        }
      }
    }
    openCalls.delete(tc.id);
    deps.bus.publish(
      'transcript',
      { type: 'updated', agentId: convId, entry: tcDone },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: convId, entry: trEntry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
    assertStepLive();
    if (pendingWorkKey) {
      deps.pendingWorkLedger.updateTurnProgress(pendingWorkKey, {
        lastActivity: tc.name,
        toolCallCount: step.toolCallCount,
      });
    }

    await deps.publishToolArtifacts(convId, conversation.ownerUserId, requestId, execRes, author, stepSignal);
    assertStepLive();
    delivery.recordToolResult(tc, execRes);

    await deps.prewarmHeicForToolResult?.(execRes);
    const collectedVision = deps.collectVisionFrames(execRes);
    if (collectedVision.length > 0) {
      visionFrames.push(...collectedVision);
    }

    const cappedLiveToolOut = await capToolResultContentAsync(execRes.output, {
      spillStore: deps.toolSpills,
      agentId: convId,
      toolName: tc.name,
      isError: Boolean(execRes.isError),
      signal: stepSignal,
      compress: deps.compressToolResult,
    });
    deps.workingState.observeToolOutcome(
      convId,
      tc.name,
      tc.arguments,
      Boolean(execRes.isError),
      execRes.output,
      speaker.id !== convId ? speaker.id : undefined,
    );
    verificationTracker.recordToolCall(tc.name, tc.arguments, Boolean(execRes.isError));
    messages.push({
      role: 'tool',
      toolCallId: tc.id,
      name: tc.name,
      content: cappedLiveToolOut,
      isError: execRes.isError,
    });
  }

  function interrupt(pivoted: boolean): void {
    // Close already published calls without ever observing their late result.
    // A pivot continues this conversation, so give the model a well-formed
    // tool response for every remaining sibling, including unstarted calls.
    const receipt = interruptedToolReceipt(pivoted);
    for (const [toolCallId, entry] of openCalls) {
      if (steerHandle) deps.turnSteer.clearActiveTool(convId, steerHandle, toolCallId);
      deps.results.closeInterruptedCall(convId, conversation.ownerUserId, requestId, toolCallId, entry, receipt);
    }
    if (signal.aborted || !pivoted) return;
    const answered = new Set(messages.slice(toolMessageStart).flatMap((m) => m.role === 'tool' ? [m.toolCallId] : []));
    for (const tc of toolCalls) {
      if (!answered.has(tc.id)) {
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: JSON.stringify(receipt), isError: true });
      }
    }
  }

  return {
    visionFrames, toolOutcomeOkById, toolOutcomeRawById, assertStepLive, interrupt,
    run: () => turn.waitForTools(stepSignal, () => executeToolBatch<ToolOutcomePayload>(toolCalls, {
      maxConcurrency: 8,
      isConcurrentSafe: (tc) => {
        if (!stepTools.isReadOnly(tc)) return false;
        const pre = stepTools.checkAutoReview(tc);
        if (pre.required || pre.blocked) return false;
        if (pathAccessApprovalReview(deps, speaker.id, userId, tc.name, tc.arguments)) return false;
        return true;
      },
      executeOne,
      onOutcome,
    })),
    dispose() {
      stepTools.discardAll();
      for (const tc of toolCalls) {
        releaseOrder(tc.id);
      }
      if (!steerHandle) {
        clearGroupCallEntries(new Set(toolCalls.map((tc) => `${batchOwnerTag}:${tc.id}`)));
      }
    },
    pause(result: Extract<TurnToolResult, { paused: true }>) {
      pauseToolBatch(deps, step, result, journalTurnId, pendingApprovalMetaById);
    },
  };
}
