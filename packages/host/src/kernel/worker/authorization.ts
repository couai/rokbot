import type { SubagentApprovalDecision } from '../approval-coordinator.js';
import { classifyAutoReviewAction, type AutoReviewClassification } from '../auto-review.js';
import {
  formatSemanticToolStep, rebaseWorktreeToolArgs, summarizeToolDetail, WorktreePathEscapeError,
  type SubagentExecutionContext,
} from '../engine/index.js';
import type { ToolCall } from '../providers/types.js';
import { buildActionSignature, type ApprovalCheck, type ToolExecutionResult } from '../tools.js';
import { AUTOMATION_TOOL_DENY, isToolDeniedByRolePolicy } from '../tools/role-policy.js';
import { truncateUtf16Safe } from '../../util/text-safe.js';
import type { WorkerSession } from './lifecycle.js';

type WorkerAuthorization =
  | { args: ToolCall['arguments'] }
  | { result: ToolExecutionResult; classification: 'aborted' | 'permission' | 'none' };

export class WorkerWallClockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerWallClockTimeoutError';
  }
}

export function formatWorkerTimeoutMessage(timeoutMs: number): string {
  return `Subagent exceeded wall-clock timeout (${Math.round(timeoutMs / 1000)}s).`;
}

function assertWithinWorkerDeadline(session: WorkerSession): void {
  if (session.deadlineMs > 0 && Date.now() >= session.deadlineMs) {
    throw new WorkerWallClockTimeoutError(formatWorkerTimeoutMessage(session.timeoutMs));
  }
}

function rejected(output: Record<string, unknown>, classification: 'aborted' | 'permission' = 'permission'): WorkerAuthorization {
  return { result: { output, isError: true }, classification };
}

function worktreeArgs(session: WorkerSession, { name, arguments: args }: ToolCall) {
  const { activeWorktree, worktreeMainWorkspaceRoot } = session;
  const root = activeWorktree?.worktreePath;
  if (!root) return args;
  return rebaseWorktreeToolArgs(name, args, root, {
    ...(worktreeMainWorkspaceRoot ? { mainWorkspaceRoot: worktreeMainWorkspaceRoot } : {}),
  });
}

/** Speculation and concurrent scheduling skip bad paths. The ordered batch reports the error. */
export function speculativeArgs(session: WorkerSession, tc: ToolCall, excludedTools: ReadonlySet<string>) {
  if (excludedTools.has(tc.name)) return null;
  try {
    return worktreeArgs(session, tc);
  } catch {
    return null;
  }
}

async function waitForApproval(
  session: WorkerSession,
  ctx: SubagentExecutionContext,
  subJournalTurnId: string,
  tc: ToolCall,
  effectiveArgs: ToolCall['arguments'],
  review: ApprovalCheck,
  reviewMeta?: AutoReviewClassification,
): Promise<SubagentApprovalDecision> {
  const { deps, params, speaker, conv } = session;
  const approvalTc = effectiveArgs === tc.arguments ? tc : { ...tc, arguments: effectiveArgs };
  const collapsedPrompt = params.prompt.replace(/\s+/g, ' ').trim();
  const taskPrompt = collapsedPrompt
    ? collapsedPrompt.length > 120
      ? `${truncateUtf16Safe(collapsedPrompt, 119).trimEnd()}…`
      : collapsedPrompt
    : undefined;
  const workerName =
    params.peerDelegation?.targetAgentName?.trim() ||
    (speaker.id !== conv.id ? speaker.name?.trim() : undefined) ||
    undefined;
  assertWithinWorkerDeadline(session);
  const { cardId, approvalTargetId, expiresAtMs } = deps.approvals.emitApprovalRequest({
    conv,
    speaker,
    userId: params.userId,
    requestId: ctx.subagentId,
    journalTurnId: subJournalTurnId,
    tc: approvalTc,
    review: {
      approvalType: review.approvalType,
      actionSignature: review.actionSignature,
      reason: review.reason ?? String(effectiveArgs.reason ?? ''),
      ...(reviewMeta?.blockedEffect ? { blockedEffect: reviewMeta.blockedEffect } : {}),
      ...(reviewMeta?.actionDescription ? { actionDescription: reviewMeta.actionDescription } : {}),
      ...(reviewMeta?.proposedAllowRule ? { proposedAllowRule: reviewMeta.proposedAllowRule } : {}),
      ...(reviewMeta?.proposedAllowRuleReplaces
        ? { proposedAllowRuleReplaces: reviewMeta.proposedAllowRuleReplaces }
        : {}),
      ...(reviewMeta?.appliedRules && reviewMeta.appliedRules.length > 0
        ? { appliedRules: reviewMeta.appliedRules }
        : {}),
    },
    ...(session.deadlineMs > 0 ? { maxExpiresAtMs: session.deadlineMs } : {}),
    subagentApproval: {
      subagentId: ctx.subagentId,
      subagentType: params.subagentType,
      background: params.background,
      ...(taskPrompt ? { taskPrompt } : {}),
      ...(workerName ? { workerName } : {}),
    },
    suppressVoiceNotice: params.origin === 'voice',
  });
  const waitStartMs = Date.now();
  const waitDetail = summarizeToolDetail(tc.name, effectiveArgs);
  const waitActivity = formatSemanticToolStep(tc.name, waitDetail, 'zh', effectiveArgs);
  deps.workerActivity.subagentLiveActivity.set(ctx.subagentId, {
    activity: `等待审批：${waitActivity}`,
    toolName: tc.name,
    startedAtMs: waitStartMs,
  });
  deps.syncActiveProgress(approvalTargetId, { publish: true });
  if (approvalTargetId !== conv.id) {
    deps.syncActiveProgress(conv.id, { publish: true });
  }
  if (params.background) {
    deps.pendingWorkLedger.updateSubagentProgress(conv.id, ctx.subagentId, {
      awaitingApproval: true,
      lastActivity: `等待审批：${tc.name}`,
    });
  }
  try {
    return await deps.approvals.waitForSubagentApproval(
      approvalTargetId,
      cardId,
      ctx.subagentId,
      ctx.signal,
      {
        ...(session.deadlineMs > 0 ? { deadlineMs: session.deadlineMs } : {}),
        expiresAtMs,
        timeoutReason: `Subagent exceeded wall-clock timeout (${Math.round(session.timeoutMs / 1000)}s) while waiting for approval`,
      },
    );
  } finally {
    deps.workerActivity.subagentLiveActivity.delete(ctx.subagentId);
    if (deps.db.db.open) {
      deps.syncActiveProgress(conv.id, { publish: true });
      if (approvalTargetId !== conv.id) {
        deps.syncActiveProgress(approvalTargetId, { publish: true });
      }
    }
    if (params.background) {
      deps.pendingWorkLedger.updateSubagentProgress(conv.id, ctx.subagentId, {
        awaitingApproval: false,
        lastActivity: tc.name,
      });
    }
  }
}

/** Re-run policy on the effective arguments even when the read was already prefetched. */
export async function authorizeWorkerTool(
  session: WorkerSession,
  ctx: SubagentExecutionContext,
  tc: ToolCall,
  excludedTools: ReadonlySet<string>,
  journalTurnId: string,
  discardPrefetches: () => void,
): Promise<WorkerAuthorization> {
  const { deps, params, speaker, conv } = session;
  const toolName = tc.name;
  if (ctx.signal.aborted) return rejected({ error: 'Subagent aborted', aborted: true, toolName }, 'aborted');
  assertWithinWorkerDeadline(session);
  const effectiveRole =
    params.role === 'automation' || params.subagentType === 'automation'
      ? 'automation'
      : params.role;
  const isAutomationContext = effectiveRole === 'automation' || Boolean(params.automationRun);
  const deniedByRolePolicy = isToolDeniedByRolePolicy(toolName, effectiveRole, params.automationRun, tc.arguments);
  if (excludedTools.has(toolName) || deniedByRolePolicy) {
    if (isAutomationContext && (deniedByRolePolicy || AUTOMATION_TOOL_DENY.has(toolName))) {
      deps.db.recordSecurityAudit({
        eventType: 'automation.tool_denied',
        actorUserId: params.userId,
        targetId: speaker.id,
        outcome: 'deny',
        detail: {
          toolName,
          subagentId: ctx.subagentId,
          subagentType: params.subagentType,
          role: effectiveRole ?? null,
          automationId: params.automationRun?.automationId ?? null,
          automationName: params.automationRun?.automationName ?? null,
        },
      });
    }
    if (deniedByRolePolicy) {
      return rejected({ error: 'Tool not available in automation runs', blockedByRolePolicy: true, toolName });
    }
    return rejected({ error: `Tool ${toolName} is disabled inside ${params.fork === true ? 'forked subagents' : 'subagents'}` });
  }

  let effectiveArgs: ToolCall['arguments'];
  try {
    effectiveArgs = worktreeArgs(session, tc);
  } catch (err) {
    return rejected({
      error: err instanceof Error ? err.message : String(err),
      code: err instanceof WorktreePathEscapeError ? err.code : 'invalid_worktree_path',
      toolName,
    });
  }
  let review = deps.tools.checkAutoReview(speaker.id, params.userId, tc.name, effectiveArgs);
  let reviewMeta: AutoReviewClassification | undefined;
  const isReadOnlyBoxGuiSub =
    tc.name === 'box_gui_action' &&
    !Array.isArray(effectiveArgs?.actions) &&
    ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(effectiveArgs?.action ?? ''));
  if (
    !review.required &&
    !review.blocked &&
    (tc.name === 'box_exec' ||
      tc.name === 'await_shell' ||
      tc.name === 'box_write_file' ||
      tc.name === 'box_edit_file' ||
      tc.name === 'box_apply_patch' ||
      tc.name === 'box_apply_edits' ||
      (tc.name === 'box_gui_action' && !isReadOnlyBoxGuiSub))
  ) {
    const llmReview = await classifyAutoReviewAction({
      db: deps.db,
      connectors: deps.connectors,
      router: deps.router,
      agentId: speaker.id,
      userId: params.userId,
      toolName: tc.name,
      args: effectiveArgs,
      signal: ctx.signal,
      cache: deps.autoReviewCache,
    });
    if (ctx.signal.aborted) return rejected({ error: 'Subagent aborted', aborted: true, toolName }, 'aborted');
    assertWithinWorkerDeadline(session);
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
        actionSignature: buildActionSignature(tc.name, effectiveArgs),
        reason: llmReview.reason,
      };
      reviewMeta = llmReview;
    }
  }
  if (review.blocked) return rejected({ error: review.reason ?? 'Blocked', toolName });
  if (!review.required) return { args: effectiveArgs };
  if (params.bubbleApprovals !== true) {
    if (params.origin === 'voice') {
      try {
        deps.voiceActivity.onVoiceMainThreadNotice?.({
          agentId: conv.id,
          userId: params.userId,
          kind: 'approval-needed',
          summary: (review.reason || tc.name).slice(0, 140),
          subagentId: ctx.subagentId,
          origin: 'voice',
        });
      } catch {
        // non-fatal voice approval notice
      }
    }
    return rejected({ error: review.reason ?? 'Tool requires interactive approval', requiresApproval: true, toolName });
  }

  // Already-running reads stay tied to ctx.signal while the worker waits.
  discardPrefetches();
  const decision = await waitForApproval(session, ctx, journalTurnId, tc, effectiveArgs, review, reviewMeta);
  if (decision === 'abort' || ctx.signal.aborted) {
    return rejected({ error: 'Subagent aborted while waiting for approval', aborted: true, toolName }, 'aborted');
  }
  if (decision === 'timeout' || (session.deadlineMs > 0 && Date.now() >= session.deadlineMs)) {
    throw new WorkerWallClockTimeoutError(formatWorkerTimeoutMessage(session.timeoutMs));
  }
  if (decision === 'deny') {
    return rejected({ error: 'User denied approval', denied: true, decision, toolName });
  }
  if (decision === 'expire') {
    return rejected({ error: 'Approval request expired', expired: true, toolName });
  }
  if (tc.name === 'request_approval') {
    return {
      result: { output: { approved: true, decision, command: effectiveArgs.command ?? null }, isError: false },
      classification: 'none',
    };
  }
  // allow / allow-once / always authorize exactly one execution.
  return { args: effectiveArgs };
}
