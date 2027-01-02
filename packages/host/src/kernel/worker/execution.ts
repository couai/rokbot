import { turnReminder } from '../context-planner.js';
import {
  executeToolBatch, formatSemanticToolStep, StreamingToolPrefetcher, summarizeToolDetail,
  type ExecutedToolOutcome, type SubagentExecutionContext, type ToolBatchStepResult,
} from '../engine/index.js';
import type { ChatMessage, ToolCall } from '../providers/types.js';
import type { PromptRole } from '../prompt/types.js';
import { capToolResultContentAsync, journaledToolResult } from '../tool-results.js';
import type { ToolExecutionResult } from '../tools.js';
import { isToolDeniedByRolePolicy } from '../tools/role-policy.js';
import type { VisionFrame } from '../turn-attachments.js';
import { NON_SUBSTANTIVE_BOOKKEEPING_TOOLS } from '../turn-delivery.js';
import { resolveCatchUpReplyTarget } from '../turn-kickoff.js';
import { parseSendToUserReason } from '../worker-wakeup-policy.js';
import { authorizeWorkerTool, speculativeArgs } from './authorization.js';
import type { WorkerContext } from './context.js';
import type { WorkerSession } from './lifecycle.js';

const EXTRA_WORKER_BOOKKEEPING_TOOLS = new Set([
  'ManageMemory',
  'UpdateMemory',
  'RecallMemory',
  'send_file',
  'box_send_file',
]);

/** Tools that do not invalidate an earlier non-terminal SendToUser delivery inside a worker. */
export function isWorkerBookkeepingTool(toolName: string): boolean {
  return NON_SUBSTANTIVE_BOOKKEEPING_TOOLS.has(toolName) || EXTRA_WORKER_BOOKKEEPING_TOOLS.has(toolName);
}

/** Bind speculative reads, ordered execution and journaled writes to the same step and schema snapshot. */
export function createWorkerToolStep(
  session: WorkerSession,
  ctx: SubagentExecutionContext,
  context: WorkerContext,
  stepIndex: number,
) {
  const { deps, params, speaker, conv } = session;
  const { excludedTools, messages } = context;
  const tools = context.refreshTools();
  const journalTurnId = `${ctx.subagentId}:step-${stepIndex}`;
  const scopeAgentId = params.peerDelegation ? speaker.id : conv.id;
  const effectiveRole: PromptRole | undefined =
    params.role === 'automation' || params.subagentType === 'automation'
      ? 'automation'
      : params.role;
  const toolOptions = {
    conversationAgentId: scopeAgentId,
    requestId: ctx.subagentId,
    isWorker: true,
    memoryContextKind: 'worker' as const,
    ...(params.peerDelegation ? { disableBackgroundShell: true } : {}),
    ...(session.activeWorktree?.worktreePath ? { isolatedWorktree: true } : {}),
    ...(effectiveRole ? { role: effectiveRole } : {}),
    ...(params.automationRun ? { automationRun: params.automationRun } : {}),
    sessionTools: tools, excludedTools, hostApproved: true, signal: ctx.signal,
    modelSupportsVision: context.modelSupportsVision,
  };
  const subVisionFrames: VisionFrame[] = [];
  const prefetcher = new StreamingToolPrefetcher<ToolExecutionResult>({
    maxConcurrency: 8,
    isReadOnly: (tc) =>
      !excludedTools.has(tc.name) &&
      !isToolDeniedByRolePolicy(tc.name, effectiveRole, params.automationRun, tc.arguments) &&
      (typeof deps.tools.isTrustedReadOnlyTool === 'function'
        ? deps.tools.isTrustedReadOnlyTool(speaker.id, tc.name, tc.arguments, { userId: params.userId })
        : deps.tools.isReadOnlyTool(speaker.id, tc.name, tc.arguments)),
  });
  const discardAll = () => prefetcher.discardAll();

  function executeApproved(tc: ToolCall, args: ToolCall['arguments']) {
    const defaultReplyTo =
      !conv.isGroup && !params.peerDelegation && params.targetUserEntryId && params.targetUserSeq
        ? resolveCatchUpReplyTarget(deps.db, conv.id, params.targetUserEntryId, params.targetUserSeq, {
            currentRequestId: ctx.subagentId,
            originRequestIds: params.originRequestIds,
          })
        : undefined;
    return deps.tools.execute(
      speaker.id,
      params.userId,
      tc.name,
      args,
      defaultReplyTo ? { ...toolOptions, defaultReplyTo } : toolOptions,
    );
  }

  function prefetch(tc: ToolCall) {
    const args = speculativeArgs(session, tc, excludedTools);
    if (!args) return;
    if (isToolDeniedByRolePolicy(tc.name, effectiveRole, params.automationRun, args)) return;
    const review = deps.tools.checkAutoReview(speaker.id, params.userId, tc.name, args);
    const allowed = !review.required && !review.blocked && !ctx.signal.aborted;
    prefetcher.maybePrefetch(tc, allowed, () => executeApproved(tc, args));
  }

  function isConcurrentSafe(tc: ToolCall): boolean {
    const args = speculativeArgs(session, tc, excludedTools);
    if (
      !args ||
      isToolDeniedByRolePolicy(tc.name, effectiveRole, params.automationRun, args) ||
      !deps.tools.isReadOnlyTool(speaker.id, tc.name, args, { userId: params.userId })
    ) {
      return false;
    }
    const review = deps.tools.checkAutoReview(speaker.id, params.userId, tc.name, args);
    return !review.required && !review.blocked;
  }

  async function executeOne(tc: ToolCall, index: number): Promise<ToolBatchStepResult<ToolExecutionResult>> {
    const authorization = await authorizeWorkerTool(session, ctx, tc, excludedTools, journalTurnId, discardAll);
    if ('result' in authorization) {
      const { result, classification } = authorization;
      return {
        status: 'completed',
        outcome: { toolCall: tc, index, result, isError: Boolean(result.isError), classification },
      };
    }
    ctx.signal.throwIfAborted();
    const { args: effectiveArgs } = authorization;
    const subDetail = summarizeToolDetail(tc.name, effectiveArgs);
    const subActivity = formatSemanticToolStep(tc.name, subDetail, 'zh', effectiveArgs);
    deps.workerActivity.subagentLiveActivity.set(ctx.subagentId, {
      activity: subActivity,
      toolName: tc.name,
      startedAtMs: Date.now(),
    });
    deps.syncActiveProgress(conv.id, { publish: true });
    const readOnly =
      typeof deps.tools.isTrustedReadOnlyTool === 'function'
        ? deps.tools.isTrustedReadOnlyTool(speaker.id, tc.name, effectiveArgs, {
            userId: params.userId,
          })
        : deps.tools.isReadOnlyTool(speaker.id, tc.name, effectiveArgs);
    const result = readOnly
      ? await (prefetcher.take(tc.id) ?? executeApproved(tc, effectiveArgs))
      : await journaledToolResult(deps.toolJournal.run<ToolExecutionResult>({
          conversationId: conv.id,
          turnId: journalTurnId,
          toolCallId: tc.id,
          toolName: tc.name,
          args: effectiveArgs,
          signal: ctx.signal,
          execute: () => executeApproved(tc, effectiveArgs),
        }));
    return {
      status: 'completed',
      outcome: {
        toolCall: tc, index, result,
        isError: Boolean(result.isError),
        classification: result.isError ? 'unknown' : 'none',
      },
    };
  }

  async function onOutcome({ toolCall: tc, result: execRes }: ExecutedToolOutcome<ToolExecutionResult>) {
    if (tc.name === 'ToolSearch' && !execRes.isError) {
      const out = execRes.output as { activated?: unknown } | undefined;
      if (Array.isArray(out?.activated) && out.activated.length) context.discover(out.activated);
    }
    if (!execRes.isError && tc.name === 'SendToUser') {
      const outRec =
        execRes.output && typeof execRes.output === 'object' && !Array.isArray(execRes.output)
          ? (execRes.output as Record<string, unknown>)
          : undefined;
      const sendReason = parseSendToUserReason(outRec?.reason ?? tc.arguments?.reason);
      if (outRec?.suppressedSilent !== true && sendReason !== 'progress') {
        session.deliveredToUser = true;
      }
      if (tc.arguments?.end_turn === true || tc.arguments?.endTurn === true || outRec?.endTurn === true) {
        session.endAfterSendToUser = true;
      }
    } else if (!isWorkerBookkeepingTool(tc.name)) {
      session.deliveredToUser = false;
      session.endAfterSendToUser = false;
    }
    if (params.background) {
      session.toolCallCount += 1;
      deps.pendingWorkLedger.updateSubagentProgress(conv.id, ctx.subagentId, {
        toolCallCount: session.toolCallCount,
        lastActivity: tc.name,
      });
    }
    deps.workingState.observeToolOutcome(
      conv.id,
      tc.name,
      tc.arguments,
      Boolean(execRes.isError),
      execRes.output,
      conv.isGroup && speaker.id !== conv.id ? speaker.id : undefined,
    );
    if (
      !execRes.isError &&
      params.origin !== 'voice' &&
      !params.peerDelegation &&
      (execRes.imageAttachment ||
        execRes.fileAttachment ||
        execRes.voiceAttachment ||
        execRes.videoAttachment ||
        execRes.handoffCard ||
        execRes.renderedCard)
    ) {
      const subAuthor = conv.isGroup
        ? { id: speaker.id, name: speaker.name, kind: 'agent' as const }
        : undefined;
      await deps.results.publishToolArtifacts(conv.id, conv.ownerUserId, ctx.subagentId, execRes, subAuthor);
      deps.db.updateAgentFields(conv.id, { lastActivityAtMs: Date.now() });
    }
    await deps.turnAttachments.prewarmHeicForToolResult?.(execRes);
    const collectedVision = deps.turnAttachments.collectVisionFrames(execRes);
    if (collectedVision.length > 0) {
      subVisionFrames.push(...collectedVision);
    }
    messages.push({
      role: 'tool',
      toolCallId: tc.id,
      name: tc.name,
      content: await capToolResultContentAsync(execRes.output, {
        spillStore: deps.toolSpills,
        agentId: scopeAgentId,
        toolName: tc.name,
        isError: Boolean(execRes.isError),
        signal: ctx.signal,
        compress: deps.compressToolResult,
      }),
      isError: execRes.isError,
    });
  }

  async function execute(toolCalls: ToolCall[], plannedMessages: ChatMessage[]) {
    try {
      await executeToolBatch(toolCalls, { maxConcurrency: 8, isConcurrentSafe, executeOne, onOutcome });
    } finally {
      discardAll();
    }
    if (subVisionFrames.length > 0) {
      const observation = deps.turnAttachments.buildVisionObservationMessage(subVisionFrames, plannedMessages);
      if (observation) messages.push(turnReminder(observation));
    }
  }

  return { tools, prefetch, discardAll, execute };
}
