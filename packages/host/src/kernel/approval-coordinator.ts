import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { BoxManager } from '../box/client.js';
import type { EventBus } from '../events/bus.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { truncateUtf16Safe } from '../util/text-safe.js';
import type { TurnLifecycle, TurnGeneration } from './turn-lifecycle.js';
import type { ApprovalExpirySweeper } from './approval-expiry.js';
import { classifyAutoReviewAction, type AutoReviewAppliedRule } from './auto-review.js';
import { PATH_ACCESS_PREFIX, pathAccessApprovalReview } from './path-access-approval.js';
import type { ModelRouter } from './router.js';
import {
  buildPendingToolBatch,
  parseParkedBatch,
  serializeParkedBatch,
  type PendingToolBatchStore,
  type ToolExecutionJournal,
  type ParkedToolBatch,
  type PendingToolExecutionContract,
} from './engine/index.js';
import type { PromptRole } from './prompt-assembler.js';
import type { ToolCall } from './providers/types.js';
import { formatFormSubmissionPrompt, formatWidgetSelectionPrompt } from './widget-selection.js';
import { emitInteractiveCardAndPark } from './turn-tool-pause.js';
import { APPROVAL_CARD_TTL_MS, computeAutomationApprovalExpiresAtMs, type ApprovalCheck, type ToolRunner, type ToolExecutionResult } from './tools.js';
import type { AutomationRunContext } from './scheduler/types.js';
import { isToolDeniedByRolePolicy } from './tools/role-policy.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { VoiceActivity } from './worker-activity.js';
import type { WebhookDispatcher } from './webhooks.js';
import { journaledToolResult, type ToolResultPublisher } from './tool-results.js';

export type SubagentApprovalDecision = 'allow' | 'allow-once' | 'always' | 'deny' | 'expire' | 'abort' | 'timeout';

export interface AutomationApprovalOutcome {
  decision: string;
  toolName?: string;
  entryId?: string;
  atMs: number;
}

interface SubagentApprovalMeta {
  subagentId: string;
  subagentType: PromptRole;
  background: boolean;
  taskPrompt?: string;
  workerName?: string;
}

interface StoredApproval {
  toolCallId?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  requestId?: string;
  journalTurnId?: string;
  userId?: string;
  speakerId?: string;
  groupRoomId?: string;
  groupRoomName?: string;
  parkedBatch?: unknown;
  subagentApproval?: {
    subagentId?: string;
    subagentType?: string;
    background?: boolean;
    taskPrompt?: string;
    workerName?: string;
  } | true;
  workerApproval?: boolean;
  automationRun?: AutomationRunContext;
}

function formatApprovalCardLabels(
  toolName: string,
  args: Record<string, unknown>,
): { title: string; subtitle: string } {
  if (toolName === 'CreateAgent' || toolName === 'UpdateAgent' || toolName === 'UpdateProfile') {
    const hasWorkspace =
      (toolName === 'CreateAgent' || toolName === 'UpdateAgent') &&
      Object.prototype.hasOwnProperty.call(args, 'workspaceDir') &&
      args.workspaceDir !== undefined;
    const targetLabel =
      toolName === 'CreateAgent' && typeof args.name === 'string' && args.name.trim()
        ? `: ${args.name.trim().slice(0, 60)}`
        : toolName === 'UpdateAgent' && typeof args.agentId === 'string' && args.agentId.trim()
          ? `: ${args.agentId.trim().slice(0, 60)}`
          : '';
    return {
      title: `Approve ${toolName}${targetLabel}`,
      subtitle: hasWorkspace
        ? 'Bot workspace directory change'
        : toolName === 'CreateAgent'
          ? 'Bot creation safety confirmation'
          : 'Bot profile safety confirmation',
    };
  }
  return {
    title: String(args.title ?? `Approve ${toolName}`),
    subtitle: String(args.subtitle ?? 'Requires approval'),
  };
}

function formatSubagentApprovalSource(src?: SubagentApprovalMeta): {
  prefix: string;
  source?: {
    kind: 'worker';
    subagentId: string;
    subagentType: string;
    workerName?: string;
    taskSummary?: string;
  };
} {
  if (!src) return { prefix: '' };
  const workerName = src.workerName?.trim() || undefined;
  const workerLabel = workerName || src.subagentType || 'worker';
  const rawTask = typeof src.taskPrompt === 'string' ? src.taskPrompt.replace(/\s+/g, ' ').trim() : '';
  const taskSummary = rawTask
    ? rawTask.length > 60
      ? `${truncateUtf16Safe(rawTask, 59).trimEnd()}…`
      : rawTask
    : undefined;
  const prefix = taskSummary ? `[Worker: ${workerLabel} · ${taskSummary}] ` : `[Worker: ${workerLabel}] `;
  return {
    prefix,
    source: {
      kind: 'worker',
      subagentId: src.subagentId,
      subagentType: src.subagentType,
      ...(workerName ? { workerName } : {}),
      ...(taskSummary ? { taskSummary } : {}),
    },
  };
}

function approvalContainerKey(msgType: string) {
  if (msgType === 'local-tool-permission' || msgType === 'connector-grant') return 'ask';
  if (msgType === 'x-money-challenge') return 'challenge';
  if (msgType === 'credential-request') return 'credentialRequest';
  return 'approval';
}

interface ApprovalCoordinatorDeps {
  boxManager: BoxManager;
  router: ModelRouter;
  db: HostDatabase;
  bus: EventBus;
  push: PushDispatcher | undefined;
  voiceActivity: VoiceActivity;
  turns: TurnLifecycle;
  tools: ToolRunner;
  pendingBatches: PendingToolBatchStore;
  pendingWorkLedger: PendingWorkLedger;
  toolJournal: ToolExecutionJournal;
  approvalExpiry: ApprovalExpirySweeper;
  syncActiveProgress: (agentId: string, opts?: { publish?: boolean }) => void;
  runHiddenTurn: (
    agentId: string,
    userId: string,
    prompt: string,
    opts: {
      role: PromptRole;
      groupSpeakerIds?: string[];
      automationRun?: AutomationRunContext;
      approvalExpiredFallback?: boolean;
    },
  ) => Promise<void>;
  runFollowUpTurn: (
    agentId: string,
    userId: string,
    prompt: string,
    opts?: {
      groupSpeakerIds?: string[];
      role?: PromptRole;
      automationRun?: AutomationRunContext;
      approvalExpiredFallback?: boolean;
    },
  ) => void;
  resumeAfterCard: (agent: AgentRecord, card: TolerantTranscriptEntry, prompt: string) => void;
  webhooks: WebhookDispatcher;
  results: ToolResultPublisher;
}

/** Claim approval rows, wake waiting workers, and queue main-thread continuations on the owning conversation. */
export class ApprovalCoordinator {
  readonly pendingSubagentApprovals = new Map<
    string,
    {
      subagentId: string;
      approvalTargetId: string;
      entryId: string;
      resolve: (decision: SubagentApprovalDecision) => void;
    }
  >();
  private readonly automationApprovalWaiters = new Map<string, Set<(outcome: AutomationApprovalOutcome) => void>>();
  private readonly automationApprovalOutcomes = new Map<string, AutomationApprovalOutcome>();
  private readonly pendingElicitations = new Map<
    string,
    (resolution: { status: 'submitted'; values: Record<string, unknown> } | { status: 'dismissed' } | { status: 'cancelled' }) => void
  >();
  private onMcpQuestionResolution:
    | ((askId: string, resolution: { status: 'answered' | 'dismissed'; values?: Record<string, unknown> }) => void)
    | null = null;

  constructor(private readonly deps: ApprovalCoordinatorDeps) {}

  setMcpQuestionResolutionHook(
    handler:
      | ((askId: string, resolution: { status: 'answered' | 'dismissed'; values?: Record<string, unknown> }) => void)
      | null,
  ): void {
    this.onMcpQuestionResolution = handler;
  }

  private notifyAutomationApprovalSettled(
    runId: string,
    outcome: Omit<AutomationApprovalOutcome, 'atMs'>,
  ): void {
    const now = Date.now();
    if (this.automationApprovalOutcomes.size > 200) {
      for (const [id, entry] of this.automationApprovalOutcomes) {
        if (now - entry.atMs > 10 * 60_000) this.automationApprovalOutcomes.delete(id);
      }
    }
    const recorded: AutomationApprovalOutcome = { ...outcome, atMs: now };
    this.automationApprovalOutcomes.set(runId, recorded);
    const waiters = this.automationApprovalWaiters.get(runId);
    if (!waiters || waiters.size === 0) return;
    this.automationApprovalWaiters.delete(runId);
    for (const resolve of waiters) {
      resolve(recorded);
    }
  }

  private listPendingApprovalRowsForAutomationRun(runId: string): Array<{ agent_id: string; entry_id: string }> {
    if (!runId || !this.deps.db.db.open) return [];
    const pattern = `%"runId":${JSON.stringify(runId)}%`;
    const rows = this.deps.db.db
      .prepare("SELECT agent_id, entry_id, tool_args_json FROM approvals WHERE status = 'pending' AND tool_args_json LIKE ?")
      .all(pattern) as Array<{ agent_id: string; entry_id: string; tool_args_json?: string }>;
    const matched: Array<{ agent_id: string; entry_id: string }> = [];
    for (const row of rows) {
      if (!row.tool_args_json) continue;
      try {
        const parsed = JSON.parse(row.tool_args_json) as StoredApproval;
        if (parsed?.automationRun?.runId === runId) {
          matched.push({ agent_id: row.agent_id, entry_id: row.entry_id });
        }
      } catch {
        // ignore malformed JSON rows
      }
    }
    return matched;
  }

  hasPendingApprovalsForAutomationRun(runId: string): boolean {
    return this.listPendingApprovalRowsForAutomationRun(runId).length > 0;
  }

  waitForAutomationApprovalSettlement(runId: string): Promise<AutomationApprovalOutcome> {
    if (!this.hasPendingApprovalsForAutomationRun(runId)) {
      const existing = this.automationApprovalOutcomes.get(runId);
      return Promise.resolve(existing ?? { decision: 'unknown', atMs: Date.now() });
    }
    return new Promise<AutomationApprovalOutcome>((resolve) => {
      let set = this.automationApprovalWaiters.get(runId);
      if (!set) {
        set = new Set();
        this.automationApprovalWaiters.set(runId, set);
      }
      set.add(resolve);
      // Re-check synchronously after registration to close any race.
      if (!this.hasPendingApprovalsForAutomationRun(runId)) {
        set.delete(resolve);
        if (set.size === 0) this.automationApprovalWaiters.delete(runId);
        const existing = this.automationApprovalOutcomes.get(runId);
        resolve(existing ?? { decision: 'unknown', atMs: Date.now() });
      }
    });
  }

  consumeAutomationApprovalOutcome(runId: string): AutomationApprovalOutcome | undefined {
    const existing = this.automationApprovalOutcomes.get(runId);
    if (existing) this.automationApprovalOutcomes.delete(runId);
    return existing;
  }

  expirePendingApprovalsForAutomationRun(runId: string, reason = 'Routine run timed out'): number {
    const rows = this.listPendingApprovalRowsForAutomationRun(runId);
    for (const row of rows) {
      this.cancelPendingSubagentApproval(row.agent_id, row.entry_id, reason);
    }
    if (rows.length > 0 || this.automationApprovalWaiters.has(runId)) {
      this.notifyAutomationApprovalSettled(runId, { decision: 'abort' });
    }
    return rows.length;
  }

  /* --------------------------- Card Resolutions -------------------------- */

  latestPendingApprovalEntryId(agentId: string): string | null {
    if (!this.deps.db.db.open) return null;
    const row = this.deps.db.db
      .prepare(
        "SELECT entry_id FROM approvals WHERE agent_id = ? AND status = 'pending' ORDER BY created_at_ms DESC LIMIT 1",
      )
      .get(agentId) as { entry_id?: string } | undefined;
    return typeof row?.entry_id === 'string' && row.entry_id ? row.entry_id : null;
  }

  /**
   * Point `awaitingUserResponse` at the newest remaining pending approval card, or clear it when
   * the last approval card settled. Other card kinds (form/widget) are left untouched.
   */
  private reconcileAwaitingApprovalFlag(agentId: string): AgentRecord | null {
    const agent = this.deps.db.getAgentRecord(agentId);
    if (!agent) return null;
    const pendingEntryId = this.latestPendingApprovalEntryId(agentId);
    const current = (agent.awaitingUserResponse ?? null) as { kind?: string; entryId?: string } | null;
    if (pendingEntryId) {
      if (current?.kind === 'approval' && current.entryId === pendingEntryId) return agent;
      return this.deps.db.updateAgentFields(agentId, {
        awaitingUserResponse: { kind: 'approval', entryId: pendingEntryId },
      });
    }
    if (current?.kind === 'approval') {
      return this.deps.db.updateAgentFields(agentId, { awaitingUserResponse: null });
    }
    return agent;
  }

  /**
   * Shared approval-card writer for the main loop pause branch and background subagents.
   * Subagent callers must not pass `parkedBatch`; they only reuse card, DB row, notifications,
   * expiry timer and progress refresh.
   */
  emitApprovalRequest(params: {
    conv: AgentRecord;
    speaker: AgentRecord;
    userId: string;
    requestId: string;
    journalTurnId: string;
    tc: ToolCall;
    review: {
      approvalType: string;
      actionSignature: string;
      reason?: string;
      blockedEffect?: string;
      actionDescription?: string;
      proposedAllowRule?: string;
      proposedAllowRuleReplaces?: string;
      appliedRules?: AutoReviewAppliedRule[];
    };
    cardId?: string;
    now?: number;
    expiresAtMs?: number;
    maxExpiresAtMs?: number;
    author?: { id: string; name: string; kind: 'agent' };
    regeneratedFromEntryId?: string;
    parkedBatch?: ParkedToolBatch | null;
    subagentApproval?: SubagentApprovalMeta;
    automationRun?: AutomationRunContext;
    suppressVoiceNotice?: boolean;
  }): { cardId: string; approvalTargetId: string; expiresAtMs: number } {
    const { conv, speaker, tc, review } = params;
    const containerKey =
      review.approvalType === 'local-tool-permission' || review.approvalType === 'connector-grant'
        ? 'ask'
        : 'approval';
    // In group chats, route approval cards to the member's 1:1 DM (never let group approve risky actions)
    const routeToMemberDm = Boolean(conv.isGroup && speaker.id !== conv.id);
    const approvalTargetId = routeToMemberDm ? speaker.id : conv.id;
    const approvalTargetRec = routeToMemberDm
      ? (this.deps.db.getAgentRecord(speaker.id) ?? conv)
      : conv;
    const now = params.now ?? Date.now();
    const cardId = params.cardId ?? `apr-${uuid().slice(0, 12)}`;
    const automationRun = params.automationRun;
    const clampedExpiry = computeAutomationApprovalExpiresAtMs(now, automationRun);
    const baseExpiry =
      params.expiresAtMs !== undefined
        ? (automationRun ? Math.min(params.expiresAtMs, clampedExpiry) : params.expiresAtMs)
        : clampedExpiry;
    const expiresAtMs =
      typeof params.maxExpiresAtMs === 'number' && Number.isFinite(params.maxExpiresAtMs)
        ? Math.min(baseExpiry, params.maxExpiresAtMs)
        : baseExpiry;
    const reason = review.reason ?? String(tc.arguments.reason ?? '');
    const { title: rawTitle, subtitle: rawSubtitle } = formatApprovalCardLabels(tc.name, tc.arguments);
    const routinePrefix = automationRun ? `[Routine: ${automationRun.automationName}] ` : '';
    const { prefix: workerPrefix, source: approvalSource } = formatSubagentApprovalSource(params.subagentApproval);
    const scopedSubtitle = `${routinePrefix}${routeToMemberDm ? `[群聊「${conv.name}」] ` : ''}${workerPrefix}${rawSubtitle}`;
    const scopedTitle = `${routinePrefix}${rawTitle}`;

    const cardEntry = this.deps.db.appendTranscriptEntry(approvalTargetId, {
      kind: 'send-message',
      id: cardId,
      streaming: false,
      requestId: params.requestId,
      ...(params.regeneratedFromEntryId && !routeToMemberDm
        ? { regeneratedFromEntryId: params.regeneratedFromEntryId }
        : {}),
      ...(params.author && !routeToMemberDm ? { author: params.author } : {}),
      message: {
        type: review.approvalType,
        title: scopedTitle,
        [containerKey]: {
          requestId: tc.id,
          toolName: String(tc.arguments.toolName ?? tc.name),
          title: scopedTitle,
          subtitle: scopedSubtitle,
          command: String(tc.arguments.command ?? JSON.stringify(tc.arguments)),
          reason,
          status: 'pending',
          expiresAtMs,
          ...(approvalSource ? { source: approvalSource } : {}),
          ...(routeToMemberDm ? { groupRoomId: conv.id, groupRoomName: conv.name } : {}),
          ...(automationRun
            ? {
                automationId: automationRun.automationId,
                automationName: automationRun.automationName,
                automationRunId: automationRun.runId,
              }
            : {}),
          ...(review.blockedEffect ? { blockedEffect: review.blockedEffect } : {}),
          ...(review.actionDescription ? { actionDescription: review.actionDescription } : {}),
          ...(review.proposedAllowRule ? { proposedAllowRule: review.proposedAllowRule } : {}),
          ...(review.proposedAllowRuleReplaces
            ? { proposedAllowRuleReplaces: review.proposedAllowRuleReplaces }
            : {}),
          ...(review.appliedRules && review.appliedRules.length > 0
            ? { appliedRules: review.appliedRules }
            : {}),
        },
      },
      timestampMs: now,
    });
    const parkedBatch = params.parkedBatch ?? null;
    if (parkedBatch) {
      this.deps.pendingBatches.park(approvalTargetId, cardId, parkedBatch);
    }
    this.deps.db.db
      .prepare(
        `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        uuid(),
        approvalTargetId,
        cardId,
        review.approvalType,
        tc.name,
        review.actionSignature,
        JSON.stringify({
          toolCallId: tc.id,
          toolName: tc.name,
          arguments: tc.arguments,
          requestId: params.requestId,
          journalTurnId: params.journalTurnId,
          userId: params.userId,
          speakerId: speaker.id,
          ...(routeToMemberDm ? { groupRoomId: conv.id, groupRoomName: conv.name } : {}),
          ...(parkedBatch ? { parkedBatch: serializeParkedBatch(parkedBatch) } : {}),
          ...(params.subagentApproval ? { subagentApproval: params.subagentApproval } : {}),
          ...(automationRun ? { automationRun } : {}),
        }),
        expiresAtMs,
        now,
      );
    this.publishApprovalCardEffects({
      approvalTargetId,
      approvalTargetRec,
      cardId,
      cardEntry,
      requestId: params.requestId,
      approvalType: review.approvalType,
      toolName: tc.name,
      reason,
      expiresAtMs,
      now,
      groupNoticeConv: routeToMemberDm ? conv : undefined,
      author: params.author,
      groupRoomId: routeToMemberDm ? conv.id : undefined,
      groupRoomName: routeToMemberDm ? conv.name : undefined,
      automationRun,
      activityTitle: `${routinePrefix}${String(tc.arguments.title ?? `Approval needed: ${tc.name}`)}`,
      notifTitle: `${routinePrefix}${String(tc.arguments.title ?? `${approvalTargetRec.name}: Approval needed`)}`,
      workerPrefix,
      approvalSource,
    });
    if (!params.suppressVoiceNotice) {
      const voiceDispatchEntry =
        this.deps.voiceActivity.voiceDispatchedAgents.get(approvalTargetId) ?? this.deps.voiceActivity.voiceDispatchedAgents.get(conv.id);
      if (voiceDispatchEntry && Date.now() - voiceDispatchEntry.atMs <= 15 * 60_000) {
        try {
          this.deps.voiceActivity.onVoiceMainThreadNotice?.({
            agentId: approvalTargetId,
            userId: approvalTargetRec.ownerUserId,
            kind: 'approval-needed',
            summary: (rawSubtitle || tc.name).slice(0, 160),
          });
        } catch {
          // non-fatal voice notice
        }
      }
    }
    return { cardId, approvalTargetId, expiresAtMs };
  }

  subagentApprovalWaiterKey(agentId: string, entryId: string): string {
    return `${agentId}\u0000${entryId}`;
  }

  /** Register before checking the signal so an already-aborted worker also closes its card. */
  async waitForSubagentApproval(
    approvalTargetId: string,
    entryId: string,
    subagentId: string,
    signal: AbortSignal,
    opts?: {
      deadlineMs?: number;
      expiresAtMs?: number;
      timeoutReason?: string;
    },
  ): Promise<SubagentApprovalDecision> {
    const key = this.subagentApprovalWaiterKey(approvalTargetId, entryId);
    const MAX_SET_TIMEOUT_MS = 2_147_483_647;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (expiryTimer !== undefined) {
        clearTimeout(expiryTimer);
        expiryTimer = undefined;
      }
    };
    const abort = () =>
      this.cancelPendingSubagentApproval(
        approvalTargetId,
        entryId,
        'Subagent aborted while waiting for approval',
        'abort',
      );
    try {
      return await new Promise<SubagentApprovalDecision>((resolve) => {
        let settled = false;
        const finish = (decision: SubagentApprovalDecision) => {
          if (settled) return;
          settled = true;
          clearTimers();
          signal.removeEventListener('abort', abort);
          this.pendingSubagentApprovals.delete(key);
          resolve(decision);
        };
        this.pendingSubagentApprovals.set(key, { subagentId, approvalTargetId, entryId, resolve: finish });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          abort();
          return;
        }

        const deadlineMs =
          typeof opts?.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) && opts.deadlineMs > 0
            ? opts.deadlineMs
            : undefined;
        const expiresAtMs =
          typeof opts?.expiresAtMs === 'number' && Number.isFinite(opts.expiresAtMs) && opts.expiresAtMs > 0
            ? opts.expiresAtMs
            : undefined;

        const armDeadlineTimer = () => {
          if (settled || deadlineMs === undefined) return;
          const remaining = deadlineMs - Date.now();
          if (remaining <= 0) {
            this.cancelPendingSubagentApproval(
              approvalTargetId,
              entryId,
              opts?.timeoutReason ?? 'Subagent exceeded wall-clock timeout while waiting for approval',
              'timeout',
            );
            return;
          }
          if (remaining <= MAX_SET_TIMEOUT_MS) {
            deadlineTimer = setTimeout(armDeadlineTimer, remaining);
            deadlineTimer.unref?.();
          }
        };

        const armExpiryTimer = () => {
          if (settled || expiresAtMs === undefined) return;
          const remaining = expiresAtMs - Date.now();
          if (remaining <= 0) {
            void this.resolveApproval({ agentId: approvalTargetId, entryId, decision: 'expire' })
              .then(() => finish('expire'))
              .catch(() => finish('expire'));
            return;
          }
          if (remaining <= MAX_SET_TIMEOUT_MS) {
            expiryTimer = setTimeout(armExpiryTimer, remaining);
            expiryTimer.unref?.();
          }
        };

        if (deadlineMs !== undefined) {
          armDeadlineTimer();
        }
        // Only arm a card-TTL timer when the card expires strictly before the task deadline;
        // otherwise the task deadline path settles the card and terminates the worker.
        if (!settled && expiresAtMs !== undefined && (deadlineMs === undefined || expiresAtMs < deadlineMs)) {
          armExpiryTimer();
        }
      });
    } finally {
      clearTimers();
      signal.removeEventListener('abort', abort);
      this.pendingSubagentApprovals.delete(key);
    }
  }

  /**
   * Cancel a pending approval card on abort/timeout. Claims the card atomically first so a
   * concurrent click/sweeper always wins cleanly; never routes through `resolveApproval('deny')`.
   */
  cancelPendingSubagentApproval(
    approvalTargetId: string,
    entryId: string,
    reason: string,
    waiterDecision: SubagentApprovalDecision = 'abort',
  ): void {
    const key = this.subagentApprovalWaiterKey(approvalTargetId, entryId);
    // `resolveApproval` claims the row and releases the waiter synchronously with no await in
    // between, so any waiter still present here has not been settled and must be released even if
    // the DB is closed or the row was already claimed externally (otherwise the worker hangs).
    const releaseWaiter = () => {
      const waiter = this.pendingSubagentApprovals.get(key);
      if (waiter) {
        this.pendingSubagentApprovals.delete(key);
        waiter.resolve(waiterDecision);
      }
    };
    if (!this.deps.db.db.open) {
      releaseWaiter();
      return;
    }
    const row = this.deps.db.db
      .prepare('SELECT tool_args_json FROM approvals WHERE agent_id = ? AND entry_id = ?')
      .get(approvalTargetId, entryId) as { tool_args_json?: string } | undefined;
    let automationRunId: string | undefined;
    if (row?.tool_args_json) {
      try {
        const parsed = JSON.parse(row.tool_args_json) as StoredApproval;
        if (typeof parsed?.automationRun?.runId === 'string' && parsed.automationRun.runId) {
          automationRunId = parsed.automationRun.runId;
        }
      } catch {
        // ignore malformed JSON
      }
    }
    const now = Date.now();
    const claim = this.deps.db.db
      .prepare(
        "UPDATE approvals SET status = 'expired', decision = 'expire', resolved_at_ms = ? WHERE agent_id = ? AND entry_id = ? AND status = 'pending'",
      )
      .run(now, approvalTargetId, entryId);
    if (claim.changes === 0) {
      releaseWaiter();
      return;
    }
    releaseWaiter();
    this.deps.approvalExpiry.forget(approvalTargetId, entryId);
    this.deps.pendingBatches.consume(approvalTargetId, entryId);
    const entry = this.deps.db.getTranscriptEntry(approvalTargetId, entryId);
    if (entry && entry.kind === 'send-message') {
      const msg = ((entry as { message?: Record<string, unknown> }).message ?? {}) as Record<string, unknown>;
      const msgType = String(msg.type ?? 'auto-review-approval');
      const containerKey = approvalContainerKey(msgType);
      const box = ((msg[containerKey] as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
      const existingReason = String(box.reason ?? '').trim();
      const nextMsg = {
        ...msg,
        [containerKey]: {
          ...box,
          status: 'expired',
          decisionAtMs: now,
          reason: existingReason ? `${existingReason} — ${reason}` : reason,
        },
      };
      const updated = this.deps.db.updateTranscriptEntry(approvalTargetId, { ...entry, message: nextMsg });
      const agent = this.deps.db.getAgentRecord(approvalTargetId);
      this.deps.bus.publish(
        'transcript',
        { type: 'updated', agentId: approvalTargetId, entry: updated },
        { ownerUserId: agent?.ownerUserId, agentId: approvalTargetId },
      );
    }
    const reconciled = this.reconcileAwaitingApprovalFlag(approvalTargetId);
    const ownerId = reconciled?.ownerUserId ?? this.deps.db.getAgentRecord(approvalTargetId)?.ownerUserId;
    if (ownerId) {
      const resolvedCount = this.deps.db.resolveApprovalActivityItems(ownerId, approvalTargetId, entryId, 'expired');
      if (resolvedCount > 0) {
        this.deps.bus.publish(
          'activity-inbox',
          { action: 'resolved', agentId: approvalTargetId, entryId },
          { ownerUserId: ownerId, agentId: approvalTargetId },
        );
      }
    }
    this.deps.syncActiveProgress(approvalTargetId, { publish: true });
    if (automationRunId && !this.hasPendingApprovalsForAutomationRun(automationRunId)) {
      this.notifyAutomationApprovalSettled(automationRunId, { decision: 'abort', entryId });
    }
  }

  async resolveApproval(params: {
    agentId: string;
    entryId: string;
    /**
     * `expire` is the Host's own sweeper settling a card whose lifetime ran out. The RPC keeps
     * accepting the four user decisions only.
     */
    decision: 'allow' | 'allow-once' | 'deny' | 'always' | 'expire';
  }): Promise<void> {
    const entry = this.deps.db.getTranscriptEntry(params.agentId, params.entryId);
    if (!entry || entry.kind !== 'send-message') {
      throw new HttpError(404, `approval entry not found: ${params.entryId}`);
    }
    const msg = ((entry as { message?: Record<string, unknown> }).message ?? {}) as Record<string, unknown>;
    const msgType = String(msg.type ?? 'auto-review-approval');
    const containerKey = approvalContainerKey(msgType);
    const box = ((msg[containerKey] as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
    if (box.status && box.status !== 'pending') {
      return;
    }
    const expiresAtMs = typeof box.expiresAtMs === 'number' ? box.expiresAtMs : undefined;
    const now = Date.now();
    if (params.decision === 'expire' && (expiresAtMs === undefined || now < expiresAtMs)) {
      return;
    }

    const expired = params.decision === 'expire' || (expiresAtMs !== undefined && now >= expiresAtMs);
    const status = expired
      ? 'expired'
      : params.decision === 'deny'
        ? 'denied'
        : params.decision === 'always'
          ? 'always-allowed'
          : 'approved';

    const aprRow = this.deps.db.db
      .prepare('SELECT action_signature, tool_name, tool_args_json, status FROM approvals WHERE agent_id = ? AND entry_id = ?')
      .get(params.agentId, params.entryId) as
      | { action_signature?: string; tool_name?: string; tool_args_json?: string; status?: string }
      | undefined;
    if (aprRow && aprRow.status && aprRow.status !== 'pending') {
      return;
    }

    let stored: StoredApproval | null = null;
    if (aprRow?.tool_args_json) {
      try {
        stored = JSON.parse(aprRow.tool_args_json) as StoredApproval;
      } catch {
        stored = null;
      }
    }
    // Subagent approval cards are settled by waking the suspended worker (if this Host still has it),
    // or by safely closing the card when the worker is gone (e.g. after a Host restart). Neither path
    // executes the tool inside resolveApproval nor wakes a follow-up parent turn, so resolve the
    // final status before any DB/transcript/activity-inbox write happens exactly once.
    const waiterKey = this.subagentApprovalWaiterKey(params.agentId, params.entryId);
    const subWaiter = this.pendingSubagentApprovals.get(waiterKey);
    const isSubagentApproval = Boolean(stored?.subagentApproval || stored?.workerApproval);
    const isOrphanSubagentAllow = isSubagentApproval && !subWaiter && !expired && params.decision !== 'deny';
    const effectiveStatus = isOrphanSubagentAllow ? 'expired' : status;
    const effectiveDecision = isOrphanSubagentAllow ? 'expire' : params.decision;
    const orphanReason = 'Subagent session ended before approval was resolved';

    const isPathAccessCard =
      msgType === 'local-tool-permission' && Boolean(aprRow?.action_signature?.startsWith(PATH_ACCESS_PREFIX));
    let oneShotPathGrant: { agentId: string; folder: string } | null = null;
    if (aprRow) {
      const claim = this.deps.db.db
        .prepare("UPDATE approvals SET status = ?, decision = ?, resolved_at_ms = ? WHERE agent_id = ? AND entry_id = ? AND status = 'pending'")
        .run(effectiveStatus, effectiveDecision, now, params.agentId, params.entryId);
      if (claim.changes === 0) return;
      if (effectiveStatus === 'always-allowed') {
        const sig = aprRow.action_signature ?? `${String(box.toolName ?? 'box_exec')}:${String(box.command ?? '')}`;
        this.deps.tools.recordAlwaysAllow(params.agentId, params.entryId, msgType, sig);
      }
      if (
        (effectiveStatus === 'approved' || effectiveStatus === 'always-allowed') &&
        isPathAccessCard &&
        stored?.toolName && stored.arguments
      ) {
        // Recheck the actual speaker, caller and tool arguments. A generic request_approval
        // can supply an action signature, but cannot authorize a filesystem grant.
        const speakerId = stored.speakerId ?? params.agentId;
        const review = pathAccessApprovalReview(this.deps, speakerId, stored.userId ?? '', stored.toolName, stored.arguments);
        if (review && review.actionSignature === aprRow.action_signature) {
          const folder = review.actionSignature.slice(PATH_ACCESS_PREFIX.length);
          if (effectiveStatus === 'always-allowed') {
            try {
              this.deps.boxManager.grantBotPathAccess(speakerId, folder, true);
            } catch (err) {
              // Settle the claimed card even if the folder can no longer be granted.
              console.warn('[path-access] refused to grant', folder, err instanceof Error ? err.message : err);
            }
          } else {
            oneShotPathGrant = { agentId: speakerId, folder };
          }
        }
      }
    } else if (effectiveStatus === 'always-allowed') {
      const sig = `${String(box.toolName ?? 'box_exec')}:${String(box.command ?? '')}`;
      this.deps.tools.recordAlwaysAllow(params.agentId, params.entryId, msgType, sig);
    }

    const updatedMsg = {
      ...msg,
      [containerKey]: {
        ...box,
        status: effectiveStatus,
        decisionAtMs: now,
        ...(isOrphanSubagentAllow
          ? {
              reason: `${String(box.reason ?? '').trim() ? `${String(box.reason)} — ` : ''}${orphanReason}`,
            }
          : {}),
      },
    };
    const updated = this.deps.db.updateTranscriptEntry(params.agentId, {
      ...entry,
      message: updatedMsg,
    });
    this.deps.approvalExpiry.forget(params.agentId, params.entryId);

    const prevAgent = this.deps.db.getAgentRecord(params.agentId);
    // Backfill the flag to another still-pending approval card, or clear it after the last one.
    const agent = this.reconcileAwaitingApprovalFlag(params.agentId) ?? prevAgent;
    this.deps.bus.publish(
      'transcript',
      { type: 'updated', agentId: params.agentId, entry: updated },
      { ownerUserId: agent?.ownerUserId, agentId: params.agentId },
    );
    const resolvedOwnerId = agent?.ownerUserId ?? prevAgent?.ownerUserId;
    if (resolvedOwnerId) {
      const resolvedActCount = this.deps.db.resolveApprovalActivityItems(
        resolvedOwnerId,
        params.agentId,
        params.entryId,
        effectiveStatus,
      );
      if (resolvedActCount > 0) {
        this.deps.bus.publish(
          'activity-inbox',
          { action: 'resolved', agentId: params.agentId, entryId: params.entryId },
          { ownerUserId: resolvedOwnerId, agentId: params.agentId },
        );
      }
    }

    if (subWaiter || isSubagentApproval) {
      if (subWaiter) {
        this.pendingSubagentApprovals.delete(waiterKey);
        subWaiter.resolve(expired ? 'expire' : params.decision);
      }
      this.deps.syncActiveProgress(params.agentId, { publish: true });
      return;
    }
    this.deps.syncActiveProgress(params.agentId, { publish: true });

    const discardBatch = () => {
      this.deps.pendingBatches.consume(params.agentId, params.entryId);
      if (stored?.automationRun) {
        this.notifyAutomationApprovalSettled(stored.automationRun.runId, {
          decision: expired ? 'expire' : 'abort',
          toolName: stored.toolName ?? aprRow?.tool_name,
          entryId: params.entryId,
        });
      }
    };
    if (!agent || (expired && !stored?.automationRun)) return discardBatch();

    // The original turn ended when the card was parked. Its continuation needs a
    // fresh cancellation fence, while the journal retains the original action ID.
    const toolName = stored?.toolName ?? aprRow?.tool_name ?? (typeof box.toolName === 'string' ? box.toolName : undefined);
    const effectiveParams = expired ? { ...params, decision: 'expire' as const } : params;
    const queued = this.deps.turns.enqueue(stored?.groupRoomId ?? params.agentId, (turn) =>
      this.resumeApproval(turn, effectiveParams, stored, box, toolName, oneShotPathGrant), discardBatch);
    if (stored?.automationRun) {
      this.notifyAutomationApprovalSettled(stored.automationRun.runId, {
        decision: effectiveParams.decision,
        toolName,
        entryId: params.entryId,
      });
    }
    return queued;
  }

  private async runWithOneShotPathAccess<T>(agentId: string, folder: string, fn: () => Promise<T>): Promise<T> {
    return await this.deps.boxManager.withOneShotPathAccess(agentId, folder, fn);
  }

  private parkApprovalCard(params: {
    agent: AgentRecord;
    requestId: string;
    journalTurnId: string;
    speakerId: string;
    userId: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    review: ApprovalCheck;
    nextParked: ParkedToolBatch | null;
    groupRoomId?: string;
    groupRoomName?: string;
    automationRun?: AutomationRunContext;
  }): void {
    const {
      agent, requestId, journalTurnId, speakerId, userId, toolCallId, toolName,
      args, review, nextParked, groupRoomId, groupRoomName, automationRun,
    } = params;
    const routeToMemberDm = Boolean(agent.isGroup && speakerId !== agent.id);
    const targetAgent = routeToMemberDm ? (this.deps.db.getAgentRecord(speakerId) ?? agent) : agent;
    const agentId = targetAgent.id;
    const effectiveGroupRoomId = groupRoomId ?? (routeToMemberDm ? agent.id : undefined);
    const effectiveGroupRoomName = groupRoomName ?? (routeToMemberDm ? agent.name : undefined);
    const nextNow = Date.now();
    const nextExpiresAtMs = computeAutomationApprovalExpiresAtMs(nextNow, automationRun);
    const nextCardId = `apr-${uuid().slice(0, 12)}`;
    const nextType = review.approvalType;
    const nextKey = nextType === 'local-tool-permission' || nextType === 'connector-grant' ? 'ask' : 'approval';
    const routinePrefix = automationRun ? `[Routine: ${automationRun.automationName}] ` : '';
    const labels = formatApprovalCardLabels(toolName, args);
    const nextTitle = `${routinePrefix}${labels.title}`;
    const nextSubtitle = `${routinePrefix}${labels.subtitle}`;
    if (nextParked) {
      this.deps.pendingBatches.park(agentId, nextCardId, nextParked);
    }
    const nextCardEntry = this.deps.db.appendTranscriptEntry(agentId, {
      kind: 'send-message',
      id: nextCardId,
      streaming: false,
      requestId,
      message: {
        type: nextType,
        title: nextTitle,
        [nextKey]: {
          requestId: toolCallId,
          toolName: String(args.toolName ?? toolName),
          title: nextTitle,
          subtitle: nextSubtitle,
          command: String(args.command ?? JSON.stringify(args)),
          reason: review.reason ?? String(args.reason ?? ''),
          status: 'pending',
          expiresAtMs: nextExpiresAtMs,
          ...(effectiveGroupRoomId ? { groupRoomId: effectiveGroupRoomId, groupRoomName: effectiveGroupRoomName } : {}),
          ...(automationRun
            ? {
                automationId: automationRun.automationId,
                automationName: automationRun.automationName,
                automationRunId: automationRun.runId,
              }
            : {}),
        },
      },
      timestampMs: nextNow,
    });
    this.deps.db.db
      .prepare(
        `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        uuid(),
        agentId,
        nextCardId,
        nextType,
        toolName,
        review.actionSignature,
        JSON.stringify({
          toolCallId,
          toolName,
          arguments: args,
          requestId,
          journalTurnId,
          userId,
          speakerId,
          ...(effectiveGroupRoomId ? { groupRoomId: effectiveGroupRoomId, groupRoomName: effectiveGroupRoomName } : {}),
          ...(nextParked ? { parkedBatch: serializeParkedBatch(nextParked) } : {}),
          ...(automationRun ? { automationRun } : {}),
        }),
        nextExpiresAtMs,
        nextNow,
      );
    this.publishApprovalCardEffects({
      approvalTargetId: agentId,
      approvalTargetRec: targetAgent,
      cardId: nextCardId,
      cardEntry: nextCardEntry,
      requestId,
      approvalType: nextType,
      toolName,
      reason: review.reason ?? String(args.reason ?? ''),
      expiresAtMs: nextExpiresAtMs,
      now: nextNow,
      groupNoticeConv: routeToMemberDm ? agent : undefined,
      groupRoomId: effectiveGroupRoomId,
      groupRoomName: effectiveGroupRoomName,
      automationRun,
      activityTitle: `${routinePrefix}${String(args.title ?? `Approval needed: ${toolName}`)}`,
      notifTitle: `${routinePrefix}${String(args.title ?? `${targetAgent.name}: Approval needed`)}`,
    });
  }

  private publishApprovalCardEffects(params: {
    approvalTargetId: string;
    approvalTargetRec: AgentRecord;
    cardId: string;
    cardEntry: TolerantTranscriptEntry;
    requestId: string;
    approvalType: string;
    toolName: string;
    reason: string;
    expiresAtMs: number;
    now: number;
    groupNoticeConv?: AgentRecord;
    author?: { id: string; name: string; kind: 'agent' };
    groupRoomId?: string;
    groupRoomName?: string;
    automationRun?: AutomationRunContext;
    activityTitle: string;
    notifTitle: string;
    workerPrefix?: string;
    approvalSource?: ReturnType<typeof formatSubagentApprovalSource>['source'];
  }): void {
    const {
      approvalTargetId,
      approvalTargetRec,
      cardId,
      cardEntry,
      requestId,
      approvalType,
      toolName,
      reason,
      expiresAtMs,
      now,
      groupNoticeConv,
      author,
      groupRoomId,
      groupRoomName,
      automationRun,
      activityTitle,
      notifTitle,
      workerPrefix = '',
      approvalSource,
    } = params;
    // Keep an existing pointer when another approval card of this target is still pending.
    const targetBeforeFlag = this.deps.db.getAgentRecord(approvalTargetId);
    const waitingOn = (targetBeforeFlag?.awaitingUserResponse ?? null) as
      | { kind?: string; entryId?: string }
      | null;
    // A new approval card intentionally takes over awaitingUserResponse even when the parent is
    // waiting on a widget/user-form; only keep the pointer when it targets another pending approval card.
    const pointsToOtherPendingCard =
      waitingOn?.kind === 'approval' &&
      typeof waitingOn.entryId === 'string' &&
      waitingOn.entryId !== cardId &&
      Boolean(
        this.deps.db.db
          .prepare("SELECT 1 AS one FROM approvals WHERE agent_id = ? AND entry_id = ? AND status = 'pending'")
          .get(approvalTargetId, waitingOn.entryId),
      );
    if (!pointsToOtherPendingCard) {
      this.deps.db.updateAgentFields(approvalTargetId, {
        awaitingUserResponse: { kind: 'approval', entryId: cardId },
      });
    }
    this.deps.approvalExpiry.schedule(approvalTargetId, cardId, expiresAtMs);
    this.deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: approvalTargetId, entry: cardEntry },
      { ownerUserId: approvalTargetRec.ownerUserId, agentId: approvalTargetId },
    );
    if (groupNoticeConv) {
      const noticeEntry = this.deps.db.appendTranscriptEntry(groupNoticeConv.id, {
        kind: 'send-message',
        id: `apr-notice-${uuid().slice(0, 10)}`,
        streaming: false,
        requestId,
        ...(author ? { author } : {}),
        message: {
          type: 'text',
          content: '需要先获得你的批准才能继续（审批卡片已发送到我的 1:1 私聊窗口，批准后我会自动回到本群继续）。',
        },
        timestampMs: Date.now(),
      });
      this.deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: groupNoticeConv.id, entry: noticeEntry },
        { ownerUserId: groupNoticeConv.ownerUserId, agentId: groupNoticeConv.id },
      );
    }
    this.deps.syncActiveProgress(approvalTargetId, { publish: true });
    this.deps.webhooks.emitWebhookEvent(approvalTargetId, 'approval.requested', {
      agentId: approvalTargetId,
      entryId: cardId,
      requestId,
      approvalType,
      toolName,
      reason,
      expiresAtMs,
      timestampMs: now,
      ...(groupRoomId ? { groupRoomId, ...(groupRoomName ? { groupRoomName } : {}) } : {}),
      ...(automationRun
        ? {
            automationId: automationRun.automationId,
            automationName: automationRun.automationName,
            automationRunId: automationRun.runId,
          }
        : {}),
    });
    const bodyText = `${workerPrefix}${reason || toolName}`;
    const aprAct = this.deps.db.createActivityItem({
      userId: approvalTargetRec.ownerUserId,
      agentId: approvalTargetId,
      kind: 'approval-needed',
      title: activityTitle,
      body: bodyText,
      payload: {
        entryId: cardId,
        requestId,
        approvalType,
        toolName,
        ...(approvalSource ? { source: approvalSource } : {}),
        ...(groupRoomId ? { groupRoomId } : {}),
        ...(automationRun
          ? {
              automationId: automationRun.automationId,
              automationName: automationRun.automationName,
              automationRunId: automationRun.runId,
            }
          : {}),
      },
    });
    this.deps.bus.publish(
      'activity-inbox',
      { action: 'created', itemId: aprAct.id, agentId: approvalTargetId },
      { ownerUserId: approvalTargetRec.ownerUserId, agentId: approvalTargetId },
    );
    const aprNotifId = uuid();
    const aprCreatedAt = new Date(now).toISOString();
    const aprDeepLink = `rokbot-local://agent/${approvalTargetId}`;
    const hostNotifSettingsAppr = this.deps.db.getHostSettings(approvalTargetRec.ownerUserId) as {
      notifications?: { isEnabled?: boolean };
    };
    if (hostNotifSettingsAppr?.notifications?.isEnabled !== false && approvalTargetRec.notifyOnUpdatesEnabled) {
      this.deps.db.db
        .prepare(
          `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
           VALUES (?, ?, ?, 'attention', ?, ?, ?, ?, ?)`,
        )
        .run(
          aprNotifId,
          approvalTargetRec.ownerUserId,
          approvalTargetId,
          notifTitle,
          bodyText,
          aprDeepLink,
          aprCreatedAt,
          now,
        );
      this.deps.bus.publishNotification(approvalTargetRec.ownerUserId, {
        id: aprNotifId,
        type: 'attention',
        agentId: approvalTargetId,
        title: notifTitle,
        body: bodyText,
        createdAt: aprCreatedAt,
        deepLink: aprDeepLink,
      });
      void this.deps.push
        ?.dispatchToUserDevices(approvalTargetRec.ownerUserId, {
          title: notifTitle,
          body: bodyText,
          agentId: approvalTargetId,
          deepLink: aprDeepLink,
          notificationId: aprNotifId,
          type: 'attention',
          priority: 'high',
        })
        .catch(() => {});
    }
  }

  private appendSkippedParkedSiblings(
    agentId: string,
    ownerUserId: string,
    parkedBatch: ParkedToolBatch,
    skipOutput: Record<string, unknown>,
  ): void {
    const groupSpeaker = parkedBatch.speakerId !== agentId ? { groupSpeakerId: parkedBatch.speakerId } : {};
    for (const sibling of parkedBatch.remainingCalls) {
      const sibTc = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'tool-call',
        ...groupSpeaker,
        id: `tc-${uuid().slice(0, 12)}`,
        toolCallId: sibling.toolCallId,
        name: sibling.outerToolName,
        input: sibling.arguments,
        status: 'error',
        requestId: parkedBatch.requestId,
        timestampMs: Date.now(),
      });
      const sibTr = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'tool-result',
        ...groupSpeaker,
        id: `tr-${uuid().slice(0, 12)}`,
        toolCallId: sibling.toolCallId,
        output: skipOutput,
        isError: true,
        requestId: parkedBatch.requestId,
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: sibTc }, { ownerUserId, agentId });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: sibTr }, { ownerUserId, agentId });
    }
  }

  private async executeApprovedToolCall(params: {
    turn: TurnGeneration;
    agent: AgentRecord;
    actor: string;
    user: string;
    requestId: string;
    journalTurnId: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    groupRoomId?: string;
    readOnly?: boolean;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
  }): Promise<ToolExecutionResult | undefined> {
    const {
      turn, agent, actor, user, requestId, journalTurnId, toolCallId, toolName, args,
      groupRoomId, readOnly = false, role, automationRun,
    } = params;
    const agentId = agent.id;
    const { signal } = turn;
    const scope = { ownerUserId: agent.ownerUserId, agentId };
    const groupSpeaker = agent.isGroup && actor !== agentId ? { groupSpeakerId: actor } : {};
    const entry = this.deps.db.appendTranscriptEntry(agentId, {
      kind: 'tool-call',
      ...groupSpeaker,
      id: `tc-${uuid().slice(0, 12)}`,
      toolCallId,
      name: toolName,
      input: args,
      status: 'running',
      requestId,
      timestampMs: Date.now(),
    });
    this.deps.bus.publish('transcript', { type: 'appended', agentId, entry }, scope);
    const execute = () =>
      this.deps.tools.execute(actor, user, toolName, args, {
        conversationAgentId: agentId,
        requestId,
        hostApproved: true,
        signal,
        ...(role ? { role } : {}),
        ...(automationRun ? { automationRun } : {}),
      });
    let result: ToolExecutionResult;
    try {
      result = await turn.waitForTools(signal, () =>
        readOnly
          ? execute()
          : journaledToolResult(
              this.deps.toolJournal.run({
                conversationId: groupRoomId ?? agentId,
                turnId: journalTurnId,
                toolCallId,
                toolName,
                args,
                signal,
                execute,
              }),
            ),
      );
    } catch (err) {
      result = { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
    if (signal.aborted) {
      this.deps.results.closeInterruptedCall(agentId, agent.ownerUserId, requestId, toolCallId, entry);
      return;
    }
    const done = this.deps.db.updateTranscriptEntry(agentId, { ...entry, status: result.isError ? 'error' : 'done' });
    const receipt = this.deps.db.appendTranscriptEntry(agentId, {
      kind: 'tool-result',
      ...groupSpeaker,
      id: `tr-${uuid().slice(0, 12)}`,
      toolCallId,
      output: result.output as Record<string, unknown>,
      isError: Boolean(result.isError),
      requestId,
      timestampMs: Date.now(),
    });
    this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: done }, scope);
    this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: receipt }, scope);
    await this.deps.results.publishToolArtifacts(agentId, agent.ownerUserId, requestId, result, undefined, signal);
    return result;
  }

  private async drainParkedBatch(params: {
    turn: TurnGeneration;
    agent: AgentRecord;
    parkedBatch: ParkedToolBatch;
    journalTurnId: string;
    groupRoomId?: string;
    groupRoomName?: string;
    automationRun?: AutomationRunContext;
  }): Promise<{ paused: boolean; aborted: boolean }> {
    const { turn, agent, parkedBatch, journalTurnId, groupRoomId, groupRoomName, automationRun } = params;
    const { signal } = turn;
    const agentId = agent.id;
    for (let idx = 0; idx < parkedBatch.remainingCalls.length; idx++) {
      if (signal.aborted) return { paused: false, aborted: true };
      const sibling = parkedBatch.remainingCalls[idx]!;
      if (sibling.outerToolName === 'emit_user_form' || sibling.outerToolName === 'emit_widget') {
        const rest = parkedBatch.remainingCalls.slice(idx + 1).map((c) => ({
          id: c.toolCallId,
          name: c.outerToolName,
          arguments: c.arguments,
        }));
        const originGroup = groupRoomId
          ? this.deps.db.getAgentRecord(groupRoomId)
          : agent.isGroup
            ? agent
            : null;
        const conversation = originGroup ?? agent;
        const speaker = this.deps.db.getAgentRecord(parkedBatch.speakerId) ?? agent;
        const isGroup = Boolean(conversation.isGroup);
        const author =
          isGroup && speaker.id !== conversation.id
            ? { id: speaker.id, name: speaker.name, kind: 'agent' as const }
            : undefined;
        const { cardTargetId } = emitInteractiveCardAndPark({
          db: this.deps.db,
          bus: this.deps.bus,
          pendingBatches: this.deps.pendingBatches,
          conversation,
          speaker,
          requestId: parkedBatch.requestId,
          userId: parkedBatch.userId,
          isGroup,
          tc: {
            id: sibling.toolCallId,
            name: sibling.outerToolName,
            arguments: sibling.arguments,
          },
          remainingToolCalls: rest,
          pausedIndex: sibling.index,
          ...(author ? { author } : {}),
        });
        if (cardTargetId !== agentId) {
          const targetRec = this.deps.db.getAgentRecord(cardTargetId);
          if (targetRec) {
            this.deps.bus.publish(
              'agent-upserted',
              { activeAgentId: cardTargetId, agent: this.deps.db.toAgentSummary(targetRec, false) },
              { ownerUserId: targetRec.ownerUserId, agentId: cardTargetId },
            );
          }
        }
        this.deps.syncActiveProgress(cardTargetId, { publish: true });
        return { paused: true, aborted: false };
      }

      if (automationRun && isToolDeniedByRolePolicy(sibling.outerToolName, 'automation', automationRun, sibling.arguments)) {
        const groupSpeaker = agent.isGroup && parkedBatch.speakerId !== agentId ? { groupSpeakerId: parkedBatch.speakerId } : {};
        const tcEntry = this.deps.db.appendTranscriptEntry(agentId, {
          kind: 'tool-call',
          ...groupSpeaker,
          id: `tc-${uuid().slice(0, 12)}`,
          toolCallId: sibling.toolCallId,
          name: sibling.outerToolName,
          input: sibling.arguments,
          status: 'error',
          requestId: parkedBatch.requestId,
          timestampMs: Date.now(),
        });
        const trEntry = this.deps.db.appendTranscriptEntry(agentId, {
          kind: 'tool-result',
          ...groupSpeaker,
          id: `tr-${uuid().slice(0, 12)}`,
          toolCallId: sibling.toolCallId,
          output: { error: 'Tool not available in automation runs', blockedByRolePolicy: true },
          isError: true,
          requestId: parkedBatch.requestId,
          timestampMs: Date.now(),
        });
        this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: tcEntry }, { ownerUserId: agent.ownerUserId, agentId });
        this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: trEntry }, { ownerUserId: agent.ownerUserId, agentId });
        continue;
      }

      const siblingReview = await this.reviewParkedCall(parkedBatch, sibling, signal);
      if (signal.aborted) return { paused: false, aborted: true };
      if (siblingReview.blocked) {
        const groupSpeaker = agent.isGroup && parkedBatch.speakerId !== agentId ? { groupSpeakerId: parkedBatch.speakerId } : {};
        const tcEntry = this.deps.db.appendTranscriptEntry(agentId, {
          kind: 'tool-call',
          ...groupSpeaker,
          id: `tc-${uuid().slice(0, 12)}`,
          toolCallId: sibling.toolCallId,
          name: sibling.outerToolName,
          input: sibling.arguments,
          status: 'error',
          requestId: parkedBatch.requestId,
          timestampMs: Date.now(),
        });
        const trEntry = this.deps.db.appendTranscriptEntry(agentId, {
          kind: 'tool-result',
          ...groupSpeaker,
          id: `tr-${uuid().slice(0, 12)}`,
          toolCallId: sibling.toolCallId,
          output: { error: siblingReview.reason ?? 'Blocked' },
          isError: true,
          requestId: parkedBatch.requestId,
          timestampMs: Date.now(),
        });
        this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: tcEntry }, { ownerUserId: agent.ownerUserId, agentId });
        this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: trEntry }, { ownerUserId: agent.ownerUserId, agentId });
        continue;
      }
      if (siblingReview.required) {
        const rest = parkedBatch.remainingCalls.slice(idx + 1).map((c) => ({
          id: c.toolCallId,
          name: c.outerToolName,
          arguments: c.arguments,
        }));
        const nextParked =
          rest.length > 0
            ? buildPendingToolBatch({
                requestId: parkedBatch.requestId,
                speakerId: parkedBatch.speakerId,
                userId: parkedBatch.userId,
                pausedToolCallId: sibling.toolCallId,
                remainingToolCalls: rest,
                startIndex: sibling.index + 1,
              })
            : null;
        this.parkApprovalCard({
          agent,
          requestId: parkedBatch.requestId,
          journalTurnId,
          speakerId: parkedBatch.speakerId,
          userId: parkedBatch.userId,
          toolCallId: sibling.toolCallId,
          toolName: sibling.outerToolName,
          args: sibling.arguments,
          review: siblingReview,
          nextParked,
          groupRoomId,
          groupRoomName,
          automationRun,
        });
        return { paused: true, aborted: false };
      }

      const readOnly =
        typeof this.deps.tools.isTrustedReadOnlyTool === 'function'
          ? this.deps.tools.isTrustedReadOnlyTool(parkedBatch.speakerId, sibling.outerToolName, sibling.arguments, {
              userId: parkedBatch.userId,
            })
          : this.deps.tools.isReadOnlyTool(parkedBatch.speakerId, sibling.outerToolName, sibling.arguments);
      await this.executeApprovedToolCall({
        turn,
        agent,
        actor: parkedBatch.speakerId,
        user: parkedBatch.userId,
        requestId: parkedBatch.requestId,
        journalTurnId,
        toolCallId: sibling.toolCallId,
        toolName: sibling.outerToolName,
        args: sibling.arguments,
        groupRoomId,
        readOnly,
        ...(automationRun ? { role: 'automation' as const, automationRun } : {}),
      });
    }
    return { paused: false, aborted: false };
  }

  private resumeAfterDrainedCard(
    agent: AgentRecord,
    card: TolerantTranscriptEntry,
    promptText: string,
    parkedBatch: ParkedToolBatch,
  ): void {
    const authorId = (card as { author?: { id?: string } }).author?.id;
    const sm = card as { message?: { widget?: { groupRoomId?: string; groupRoomName?: string }; form?: { groupRoomId?: string; groupRoomName?: string } } };
    const originGroupId = sm.message?.widget?.groupRoomId ?? sm.message?.form?.groupRoomId;
    const originGroupName = sm.message?.widget?.groupRoomName ?? sm.message?.form?.groupRoomName;
    const queueTargetId = originGroupId && !agent.isGroup ? originGroupId : agent.id;
    const effectiveGroupRoomId = originGroupId ?? (agent.isGroup ? agent.id : undefined);
    const effectiveGroupRoomName = originGroupName ?? (agent.isGroup ? agent.name : undefined);

    void this.deps.turns.enqueue(
      queueTargetId,
      async (turn) => {
        if (turn.signal.aborted || this.deps.pendingWorkLedger.shuttingDown) return;
        const currentAgent = this.deps.db.getAgentRecord(agent.id) ?? agent;
        const drainResult = await this.drainParkedBatch({
          turn,
          agent: currentAgent,
          parkedBatch,
          journalTurnId: `${parkedBatch.requestId}:card:${card.id}`,
          groupRoomId: effectiveGroupRoomId,
          groupRoomName: effectiveGroupRoomName,
        });
        if (turn.signal.aborted || drainResult.aborted) return;
        const latestAgent = this.deps.db.getAgentRecord(agent.id) ?? currentAgent;
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agent.id, agent: this.deps.db.toAgentSummary(latestAgent, false) },
          { ownerUserId: latestAgent.ownerUserId, agentId: agent.id },
        );
        if (drainResult.paused) return;
        if (originGroupId && !latestAgent.isGroup) {
          this.deps.runFollowUpTurn(originGroupId, latestAgent.ownerUserId, promptText, {
            groupSpeakerIds: [latestAgent.id],
          });
        } else if (latestAgent.isGroup && authorId) {
          this.deps.runFollowUpTurn(latestAgent.id, latestAgent.ownerUserId, promptText, {
            groupSpeakerIds: [authorId],
          });
        } else if (this.deps.turns.queued(latestAgent.id) === 0) {
          this.deps.runFollowUpTurn(latestAgent.id, latestAgent.ownerUserId, promptText);
        }
      },
      () => {},
    );
  }

  /** Parked siblings have not passed the turn's risk or folder checks yet. */
  private async reviewParkedCall(
    batch: ParkedToolBatch, call: PendingToolExecutionContract, signal: AbortSignal,
  ): Promise<ApprovalCheck> {
    const { speakerId, userId, requestId } = batch;
    const { outerToolName: name, arguments: args } = call;
    const review = this.deps.tools.checkAutoReview(speakerId, userId, name, args, requestId);
    if (review.required || review.blocked) return review;

    const isReadOnlyBoxGui =
      name === 'box_gui_action' &&
      !Array.isArray(args?.actions) &&
      ['screen', 'windows', 'active_window', 'ui_tree'].includes(String(args?.action ?? ''));
    if (
      name === 'box_exec' ||
      name === 'await_shell' ||
      name === 'box_write_file' ||
      name === 'box_edit_file' ||
      name === 'box_apply_patch' ||
      name === 'box_apply_edits' ||
      (name === 'box_gui_action' && !isReadOnlyBoxGui)
    ) {
      const risk = await classifyAutoReviewAction({
        db: this.deps.db, router: this.deps.router, connectors: this.deps.tools.connectors,
        agentId: speakerId, userId, toolName: name, args, signal,
      });
      if (risk.decision === 'block' || (risk.decision === 'ask' && risk.source !== 'default')) {
        return {
          required: risk.decision === 'ask', blocked: risk.decision === 'block',
          approvalType: 'auto-review-approval', actionSignature: review.actionSignature, reason: risk.reason,
        };
      }
    }
    return pathAccessApprovalReview(this.deps, speakerId, userId, name, args) ?? review;
  }

  private async resumeApproval(
    turn: TurnGeneration, params: { agentId: string; entryId: string; decision: string },
    stored: StoredApproval | null, box: Record<string, unknown>, realToolName?: string,
    oneShotPathGrant: { agentId: string; folder: string } | null = null,
  ): Promise<void> {
    try {
      const agent = this.deps.db.getAgentRecord(params.agentId);
      const tcId = stored?.toolCallId ?? `tc-${uuid().slice(0, 8)}`;
      const tcArgs = stored?.arguments ?? {};
      const reqId = stored?.requestId ?? `req-${uuid().slice(0, 12)}`;
      const journalTurnId = stored?.journalTurnId ?? reqId;
      const userId = stored?.userId ?? agent?.ownerUserId ?? '';
      const speakerId = stored?.speakerId ?? params.agentId;
      const parkedBatch: ParkedToolBatch | null =
        this.deps.pendingBatches.consume(params.agentId, params.entryId) ?? parseParkedBatch(stored?.parkedBatch);

      if (!agent || this.deps.pendingWorkLedger.shuttingDown) return;
      const { agentId } = params;
      const { signal } = turn;
      const scope = { ownerUserId: agent.ownerUserId, agentId };
      const executeApproved = (
        actor: string, user: string, requestId: string, toolCallId: string,
        toolName: string, args: Record<string, unknown>, readOnly = false,
      ): Promise<ToolExecutionResult | undefined> =>
        this.executeApprovedToolCall({
          turn,
          agent,
          actor,
          user,
          requestId,
          journalTurnId,
          toolCallId,
          toolName,
          args,
          groupRoomId: stored?.groupRoomId,
          readOnly,
          ...(stored?.automationRun ? { role: 'automation' as const, automationRun: stored.automationRun } : {}),
        });

      let shouldResumeTurn = false;
      let approvedToolSummary = '';

      if (params.decision === 'allow' || params.decision === 'allow-once' || params.decision === 'always') {
        if (realToolName && realToolName !== 'request_approval') {
          if (!oneShotPathGrant) {
            const pathReview = pathAccessApprovalReview(this.deps, speakerId, userId, realToolName, tcArgs);
            if (pathReview?.required) {
              this.parkApprovalCard({
                agent,
                requestId: reqId,
                journalTurnId,
                speakerId,
                userId,
                toolCallId: tcId,
                toolName: realToolName,
                args: tcArgs,
                review: pathReview,
                nextParked: parkedBatch && parkedBatch.remainingCalls.length > 0 ? parkedBatch : null,
                groupRoomId: stored?.groupRoomId,
                groupRoomName: stored?.groupRoomName,
                automationRun: stored?.automationRun,
              });
              return;
            }
          }
          let execRes: ToolExecutionResult | undefined;
          if (oneShotPathGrant) {
            let grantEntered = false;
            try {
              execRes = await this.runWithOneShotPathAccess(oneShotPathGrant.agentId, oneShotPathGrant.folder, () => {
                grantEntered = true;
                return executeApproved(speakerId, userId, reqId, tcId, realToolName, tcArgs);
              });
            } catch (err) {
              if (grantEntered) throw err;
              const reason = err instanceof Error ? err.message : String(err);
              console.warn('[path-access] refused one-shot grant', oneShotPathGrant.folder, reason);
              const errOutput = { error: `One-shot path access refused: ${reason}` };
              const tcEntry = this.deps.db.appendTranscriptEntry(agentId, {
                kind: 'tool-call',
                id: `tc-${uuid().slice(0, 12)}`,
                toolCallId: tcId,
                name: realToolName,
                input: tcArgs,
                status: 'error',
                requestId: reqId,
                timestampMs: Date.now(),
              });
              this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: tcEntry }, scope);
              const trEntry = this.deps.db.appendTranscriptEntry(agentId, {
                kind: 'tool-result',
                id: `tr-${uuid().slice(0, 12)}`,
                toolCallId: tcId,
                output: errOutput,
                isError: true,
                requestId: reqId,
                timestampMs: Date.now(),
              });
              this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: trEntry }, scope);
              execRes = { output: errOutput, isError: true };
            }
          } else {
            execRes = await executeApproved(speakerId, userId, reqId, tcId, realToolName, tcArgs);
          }
          if (!execRes || signal.aborted) return;
          try {
            const rawOut = typeof execRes.output === 'string' ? execRes.output : JSON.stringify(execRes.output ?? {});
            approvedToolSummary = rawOut.length > 1500 ? `${rawOut.slice(0, 1500)}...[truncated]` : rawOut;
          } catch {
            approvedToolSummary = '';
          }

        } else {
          const actionName = String(box.toolName ?? 'box_exec');
          const tcEntry = this.deps.db.appendTranscriptEntry(params.agentId, {
            kind: 'tool-call',
            id: `tc-${uuid().slice(0, 12)}`,
            toolCallId: tcId,
            name: actionName,
            input: { command: box.command },
            status: 'done',
            requestId: reqId,
            timestampMs: Date.now(),
          });
          this.deps.bus.publish('transcript', { type: 'appended', agentId: params.agentId, entry: tcEntry }, { ownerUserId: agent.ownerUserId, agentId: params.agentId });
          const trEntry = this.deps.db.appendTranscriptEntry(params.agentId, {
            kind: 'tool-result',
            id: `tr-${uuid().slice(0, 12)}`,
            toolCallId: tcId,
            output: { approved: true, decision: params.decision, command: box.command ?? null },
            isError: false,
            requestId: reqId,
            timestampMs: Date.now(),
          });
          this.deps.bus.publish('transcript', { type: 'appended', agentId: params.agentId, entry: trEntry }, { ownerUserId: agent.ownerUserId, agentId: params.agentId });
        }
        shouldResumeTurn = true;
      } else if (params.decision === 'deny' || params.decision === 'expire') {
        const isExpire = params.decision === 'expire';
        const deniedToolName = realToolName || String(box.toolName ?? 'tool');
        const tcEntry = this.deps.db.appendTranscriptEntry(params.agentId, {
          kind: 'tool-call',
          id: `tc-${uuid().slice(0, 12)}`,
          toolCallId: tcId,
          name: deniedToolName,
          input: tcArgs,
          status: 'error',
          requestId: reqId,
          timestampMs: Date.now(),
        });
        this.deps.bus.publish('transcript', { type: 'appended', agentId: params.agentId, entry: tcEntry }, { ownerUserId: agent.ownerUserId, agentId: params.agentId });
        const trEntry = this.deps.db.appendTranscriptEntry(params.agentId, {
          kind: 'tool-result',
          id: `tr-${uuid().slice(0, 12)}`,
          toolCallId: tcId,
          output: isExpire
            ? { error: 'Approval request timed out without user response', expired: true, decision: 'expire' }
            : { error: 'User denied approval', denied: true, decision: 'deny' },
          isError: true,
          requestId: reqId,
          timestampMs: Date.now(),
        });
        this.deps.bus.publish('transcript', { type: 'appended', agentId: params.agentId, entry: trEntry }, { ownerUserId: agent.ownerUserId, agentId: params.agentId });
        if (parkedBatch && parkedBatch.remainingCalls.length > 0) {
          const skipOutput = isExpire
            ? { error: 'Skipped because preceding approval request timed out', expired: true, decision: 'expire' }
            : { error: 'Skipped because user denied preceding approval request', denied: true, decision: 'deny' };
          this.appendSkippedParkedSiblings(params.agentId, agent.ownerUserId, parkedBatch, skipOutput);
        }
        shouldResumeTurn = true;
      }

      if (
        shouldResumeTurn &&
        params.decision !== 'deny' &&
        params.decision !== 'expire' &&
        parkedBatch &&
        parkedBatch.remainingCalls.length > 0
      ) {
        // Execute any remaining sibling tool calls from the paused assistant turn in strict order.
        const drainResult = await this.drainParkedBatch({
          turn,
          agent,
          parkedBatch,
          journalTurnId,
          groupRoomId: stored?.groupRoomId,
          groupRoomName: stored?.groupRoomName,
          automationRun: stored?.automationRun,
        });
        if (drainResult.aborted) return;
        if (drainResult.paused) {
          shouldResumeTurn = false;
        }
      }

      if (!signal.aborted) {
        const latestAgent = this.deps.db.getAgentRecord(params.agentId) ?? agent;
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: params.agentId, agent: this.deps.db.toAgentSummary(latestAgent, false) },
          { ownerUserId: latestAgent.ownerUserId, agentId: params.agentId },
        );
        if (shouldResumeTurn && !signal.aborted) {
          const originGroupId = stored?.groupRoomId;
          const originGroup = originGroupId ? this.deps.db.getAgentRecord(originGroupId) : null;
          const memberRec = this.deps.db.getAgentRecord(speakerId);
          // The group has its own queue: a busy 1:1 chat does not hold the work back.
          if (originGroup && originGroup.isGroup && memberRec) {
            const decisionLabel =
              params.decision === 'expire'
                ? 'expired without response'
                : params.decision === 'deny'
                  ? 'denied'
                  : 'approved';
            const outClause = approvedToolSummary ? `\n\nTool output summary:\n${approvedToolSummary}` : '';
            const resumeHint = `[Group room resume after 1:1 approval] Your pending action (${realToolName ?? 'tool'}) was ${decisionLabel} by the user in your 1:1 DM.${outClause}\n\nContinue and post the outcome directly in this group chat "${originGroup.name}".`;
            void this.deps.runHiddenTurn(originGroup.id, userId, resumeHint, {
              role: stored?.automationRun ? 'automation' : 'parent',
              groupSpeakerIds: [speakerId],
              ...(stored?.automationRun ? { automationRun: stored.automationRun } : {}),
              ...(params.decision === 'expire' ? { approvalExpiredFallback: true } : {}),
            });
          } else if (stored?.automationRun) {
            const toolLabel = realToolName || String(box.toolName ?? 'tool');
            if (params.decision === 'expire') {
              const resumePrompt = `[Routine "${stored.automationRun.automationName}" approval expired] Your pending tool call (${toolLabel}) timed out without user response and was not executed. Do not request approval again for this run; summarize the situation briefly or reply concisely.`;
              void this.deps.runHiddenTurn(params.agentId, userId, resumePrompt, {
                role: 'automation',
                automationRun: stored.automationRun,
                approvalExpiredFallback: true,
              });
            } else if (params.decision === 'deny') {
              const resumePrompt = `[Routine "${stored.automationRun.automationName}" approval denied] Your pending tool call (${toolLabel}) was denied by the user and was not executed. Wrap up this routine run accordingly.`;
              void this.deps.runHiddenTurn(params.agentId, userId, resumePrompt, {
                role: 'automation',
                automationRun: stored.automationRun,
              });
            } else {
              const outClause = approvedToolSummary ? `\n\nTool output summary:\n${approvedToolSummary}` : '';
              const resumePrompt = `[Routine "${stored.automationRun.automationName}" approval granted] Your pending tool call (${toolLabel}) was approved and executed.${outClause}\n\nContinue and finish this routine run.`;
              void this.deps.runHiddenTurn(params.agentId, userId, resumePrompt, {
                role: 'automation',
                automationRun: stored.automationRun,
              });
            }
          } else {
            this.deps.runFollowUpTurn(params.agentId, userId, '');
          }
        }
      }
    } finally {
      if (stored?.automationRun) {
        this.notifyAutomationApprovalSettled(stored.automationRun.runId, {
          decision: params.decision,
          toolName: realToolName,
          entryId: params.entryId,
        });
      }
    }
  }

  emitElicitationForm(params: {
    conv: AgentRecord;
    requestId: string;
    title: string;
    description: string;
    fields: Array<{ name: string; label: string; type?: string; required?: boolean; options?: string[] }>;
    url?: string;
  }): { entryId: string; targetAgentId: string } {
    const entryId = `elic-${uuid().slice(0, 12)}`;
    const now = Date.now();
    const targetAgentId = params.conv.id;
    const entry = this.deps.db.appendTranscriptEntry(targetAgentId, {
      kind: 'send-message',
      id: entryId,
      streaming: false,
      requestId: params.requestId,
      message: {
        type: 'user-form',
        title: params.title,
        form: {
          title: params.title,
          description: params.description,
          ...(params.url ? { url: params.url } : {}),
          fields: params.fields,
        },
        acpElicitation: true,
      },
      timestampMs: now,
    });
    this.deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: targetAgentId, entry },
      { ownerUserId: params.conv.ownerUserId, agentId: targetAgentId },
    );
    const updated = this.deps.db.updateAgentFields(targetAgentId, {
      awaitingUserResponse: { kind: 'user-form', entryId },
    });
    if (updated) {
      this.deps.bus.publish(
        'agent-upserted',
        { activeAgentId: targetAgentId, agent: this.deps.db.toAgentSummary(updated, false) },
        { ownerUserId: updated.ownerUserId, agentId: targetAgentId },
      );
    }
    return { entryId, targetAgentId };
  }

  async waitForElicitationResponse(
    agentId: string,
    entryId: string,
    signal: AbortSignal,
  ): Promise<{ status: 'submitted'; values: Record<string, unknown> } | { status: 'dismissed' } | { status: 'cancelled' }> {
    const key = this.subagentApprovalWaiterKey(agentId, entryId);
    const onAbort = () => {
      const waiter = this.pendingElicitations.get(key);
      if (waiter) {
        this.pendingElicitations.delete(key);
        waiter({ status: 'cancelled' });
      }
    };
    try {
      return await new Promise((resolve) => {
        this.pendingElicitations.set(key, resolve);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.pendingElicitations.delete(key);
    }
  }

  submitUserForm(agentId: string, entryId: string, values: Record<string, unknown>): void {
    const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
    if (!entry || entry.kind !== 'send-message') throw new HttpError(404, `form entry not found: ${entryId}`);
    const prevResolution = (entry as { formResolution?: { status?: string } | null }).formResolution;
    const wasDismissed =
      prevResolution?.status === 'dismissed' || Boolean((entry as { widgetDismissed?: boolean }).widgetDismissed);
    const prevRespondedVal = (entry as { respondedValue?: unknown }).respondedValue;
    const wasResponded = prevResolution != null || (prevRespondedVal !== null && prevRespondedVal !== undefined);
    const updated = this.deps.db.updateTranscriptEntry(agentId, {
      ...entry,
      formResolution: { status: 'submitted', values, submittedAtMs: Date.now() },
    });
    const parkedBatch = this.deps.pendingBatches.consume(agentId, entryId);
    const pendingApprovalEntryId = this.latestPendingApprovalEntryId(agentId);
    const agent = this.deps.db.updateAgentFields(agentId, {
      awaitingUserResponse: pendingApprovalEntryId
        ? { kind: 'approval', entryId: pendingApprovalEntryId }
        : null,
    });
    this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: updated }, { ownerUserId: agent?.ownerUserId, agentId });
    if (agent) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: agentId, agent: this.deps.db.toAgentSummary(agent, false) }, { ownerUserId: agent.ownerUserId, agentId });
      const mcpAskId = (entry as { message?: { mcpAskId?: unknown } }).message?.mcpAskId;
      if (typeof mcpAskId === 'string' && mcpAskId.trim()) {
        if (!wasDismissed && !wasResponded) {
          this.onMcpQuestionResolution?.(mcpAskId.trim(), { status: 'answered', values });
        }
        return;
      }
      const elicWaiter = this.pendingElicitations.get(this.subagentApprovalWaiterKey(agentId, entryId));
      if (elicWaiter) {
        this.pendingElicitations.delete(this.subagentApprovalWaiterKey(agentId, entryId));
        if (!wasDismissed && !wasResponded) {
          elicWaiter({ status: 'submitted', values });
        }
        return;
      }
      if (!wasDismissed && !wasResponded) {
        const sm = entry as { message?: { form?: Record<string, unknown>; widget?: Record<string, unknown> } };
        const card = sm.message?.form ?? sm.message?.widget ?? (sm.message as Record<string, unknown> | undefined);
        const promptText = formatFormSubmissionPrompt(card, values);
        if (parkedBatch && parkedBatch.remainingCalls.length > 0) {
          this.resumeAfterDrainedCard(agent, entry, promptText, parkedBatch);
        } else {
          this.deps.resumeAfterCard(agent, entry, promptText);
        }
      }
    }
  }

  dismissUserForm(agentId: string, entryId: string): void {
    const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
    if (!entry || entry.kind !== 'send-message') throw new HttpError(404, `form entry not found: ${entryId}`);
    const prevResolution = (entry as { formResolution?: { status?: string } | null }).formResolution;
    const wasDismissed =
      prevResolution?.status === 'dismissed' || Boolean((entry as { widgetDismissed?: boolean }).widgetDismissed);
    const prevRespondedVal = (entry as { respondedValue?: unknown }).respondedValue;
    const wasResponded = prevResolution != null || (prevRespondedVal !== null && prevRespondedVal !== undefined);
    const prevAgent = this.deps.db.getAgentRecord(agentId);
    const awaitingEntryId = (prevAgent?.awaitingUserResponse as { entryId?: string } | null)?.entryId;

    const updated = this.deps.db.updateTranscriptEntry(agentId, {
      ...entry,
      formResolution: { status: 'dismissed', dismissedAtMs: Date.now() },
    });
    const parkedBatch = this.deps.pendingBatches.consume(agentId, entryId);
    const pendingApprovalEntryId = this.latestPendingApprovalEntryId(agentId);
    const agent = this.deps.db.updateAgentFields(agentId, {
      awaitingUserResponse: pendingApprovalEntryId
        ? { kind: 'approval', entryId: pendingApprovalEntryId }
        : null,
    });
    this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: updated }, { ownerUserId: agent?.ownerUserId, agentId });
    if (agent) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: agentId, agent: this.deps.db.toAgentSummary(agent, false) }, { ownerUserId: agent.ownerUserId, agentId });
      const mcpAskId = (entry as { message?: { mcpAskId?: unknown } }).message?.mcpAskId;
      if (typeof mcpAskId === 'string' && mcpAskId.trim()) {
        if (!wasDismissed && !wasResponded) {
          this.onMcpQuestionResolution?.(mcpAskId.trim(), { status: 'dismissed' });
        }
        return;
      }
      const elicWaiter = this.pendingElicitations.get(this.subagentApprovalWaiterKey(agentId, entryId));
      if (elicWaiter) {
        this.pendingElicitations.delete(this.subagentApprovalWaiterKey(agentId, entryId));
        if (!wasDismissed && !wasResponded) {
          elicWaiter({ status: 'dismissed' });
        }
        return;
      }
      if (!wasDismissed && !wasResponded) {
        if (parkedBatch && parkedBatch.remainingCalls.length > 0) {
          this.appendSkippedParkedSiblings(agentId, agent.ownerUserId, parkedBatch, {
            error: 'Skipped because user dismissed selection card',
            dismissed: true,
          });
        }
        if (awaitingEntryId === entryId) {
          this.deps.resumeAfterCard(agent, entry, '[User dismissed selection card]');
        }
      }
    }
  }

  respondToWidget(agentId: string, entryId: string, value: unknown): void {
    const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
    if (!entry || entry.kind !== 'send-message') throw new HttpError(404, `widget entry not found: ${entryId}`);
    const wasDismissed = Boolean((entry as { widgetDismissed?: boolean }).widgetDismissed);
    const prevVal = (entry as { respondedValue?: unknown }).respondedValue;
    const wasResponded = prevVal !== null && prevVal !== undefined;
    const updated = this.deps.db.updateTranscriptEntry(agentId, {
      ...entry,
      respondedValue: value,
    });
    const hasValue = value !== null && value !== undefined;
    const parkedBatch =
      wasDismissed || wasResponded || hasValue ? this.deps.pendingBatches.consume(agentId, entryId) : undefined;
    const pendingApprovalEntryId = this.latestPendingApprovalEntryId(agentId);
    const agent = this.deps.db.updateAgentFields(agentId, {
      awaitingUserResponse: pendingApprovalEntryId
        ? { kind: 'approval', entryId: pendingApprovalEntryId }
        : null,
    });
    this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: updated }, { ownerUserId: agent?.ownerUserId, agentId });
    if (agent) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: agentId, agent: this.deps.db.toAgentSummary(agent, false) }, { ownerUserId: agent.ownerUserId, agentId });
      if (!wasDismissed && !wasResponded && hasValue) {
        const sm = entry as { message?: { widget?: Record<string, unknown>; form?: Record<string, unknown> } };
        const card = sm.message?.widget ?? sm.message?.form ?? (sm.message as Record<string, unknown> | undefined);
        const promptText = formatWidgetSelectionPrompt(card, value);
        if (parkedBatch && parkedBatch.remainingCalls.length > 0) {
          this.resumeAfterDrainedCard(agent, entry, promptText, parkedBatch);
        } else {
          this.deps.resumeAfterCard(agent, entry, promptText);
        }
      }
    }
  }

  dismissWidget(agentId: string, entryId: string): void {
    const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
    if (!entry || entry.kind !== 'send-message') throw new HttpError(404, `widget entry not found: ${entryId}`);
    const wasDismissed = Boolean((entry as { widgetDismissed?: boolean }).widgetDismissed);
    const prevVal = (entry as { respondedValue?: unknown }).respondedValue;
    const wasResponded = prevVal !== null && prevVal !== undefined;
    const prevAgent = this.deps.db.getAgentRecord(agentId);
    const awaitingEntryId = (prevAgent?.awaitingUserResponse as { entryId?: string } | null)?.entryId;

    const updated = this.deps.db.updateTranscriptEntry(agentId, {
      ...entry,
      widgetDismissed: true,
    });
    const parkedBatch = this.deps.pendingBatches.consume(agentId, entryId);
    const pendingApprovalEntryId = this.latestPendingApprovalEntryId(agentId);
    const agent = this.deps.db.updateAgentFields(agentId, {
      awaitingUserResponse: pendingApprovalEntryId
        ? { kind: 'approval', entryId: pendingApprovalEntryId }
        : null,
    });
    this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: updated }, { ownerUserId: agent?.ownerUserId, agentId });
    if (agent) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: agentId, agent: this.deps.db.toAgentSummary(agent, false) }, { ownerUserId: agent.ownerUserId, agentId });
      const mcpAskId = (entry as { message?: { mcpAskId?: unknown } }).message?.mcpAskId;
      if (typeof mcpAskId === 'string' && mcpAskId.trim()) {
        if (!wasDismissed && !wasResponded) {
          this.onMcpQuestionResolution?.(mcpAskId.trim(), { status: 'dismissed' });
        }
        return;
      }
      const elicWaiter = this.pendingElicitations.get(this.subagentApprovalWaiterKey(agentId, entryId));
      if (elicWaiter) {
        this.pendingElicitations.delete(this.subagentApprovalWaiterKey(agentId, entryId));
        if (!wasDismissed && !wasResponded) {
          elicWaiter({ status: 'dismissed' });
        }
        return;
      }
      if (!wasDismissed && !wasResponded) {
        if (parkedBatch && parkedBatch.remainingCalls.length > 0) {
          this.appendSkippedParkedSiblings(agentId, agent.ownerUserId, parkedBatch, {
            error: 'Skipped because user dismissed selection card',
            dismissed: true,
          });
        }
        if (awaitingEntryId === entryId) {
          this.deps.resumeAfterCard(agent, entry, '[User dismissed selection card]');
        }
      }
    }
  }
}
