import type { HostDatabase } from '../storage/db.js';
import {
  buildRalphWorkerPrompt,
  evaluateCircuitBreaker,
  parseGoalStatusMarker,
  runDeclarativeWorkflow,
  type WorkflowResult,
  type WorkflowSpec,
  type SubagentRuntime,
  type WorkingStateProjector,
  type WorkerResourceLock,
  type WorktreeInfo,
} from './engine/index.js';
import type { PromptRole } from './prompt-assembler.js';
import type { ChatMessage, ToolSpec } from './providers/types.js';
import type { AutomationRunContext } from './scheduler/types.js';
import type { SentPrefixState } from './context-planner.js';
import type { TurnRouteSnapshot } from './router.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { WorkerActivity } from './worker-activity.js';
import { sanitizeWorkerMessagesForResume } from './worker/lifecycle.js';
import type { TurnAttachments } from './turn-attachments.js';
import type { WorkerLoop } from './worker-loop.js';

interface WorkerDelegationDeps {
  db: HostDatabase;
  workerActivity: WorkerActivity;
  pendingWorkLedger: PendingWorkLedger;
  subagents: SubagentRuntime;
  workerResourceLock: WorkerResourceLock;
  workingState: WorkingStateProjector;
  syncActiveProgress: (agentId: string, opts?: { publish?: boolean }) => void;
  executeSubagentLoop: WorkerLoop['executeSubagentLoop'];
  turnAttachments: TurnAttachments;
}

/** Route worker requests, including sticky resumes, domain locks and workflow steps. */
export class WorkerDelegation {
  private static readonly STICKY_WORKER_TTL_MS = 15 * 60 * 1000;
  private static readonly STICKY_SWEEP_INTERVAL_MS = 60 * 1000;
  private lastStickySweepAtMs = 0;

  constructor(private readonly deps: WorkerDelegationDeps) {}

  async runSubagent(params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    subagentType: PromptRole;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    maxSteps?: number;
    fork?: boolean;
    worktree?: boolean;
    bubbleApprovals?: boolean;
    sourceUserEntryId?: string;
    attachSourceUserContext?: boolean;
  }) {
    const { promise } = this.deps.executeSubagentLoop({ ...params, background: false });
    return await promise;
  }

  spawnBackgroundSubagent(params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    subagentType: PromptRole;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    maxSteps?: number;
    wakeParent?: boolean;
    fork?: boolean;
    worktree?: boolean;
    bubbleApprovals?: boolean;
    sourceUserEntryId?: string;
    attachSourceUserContext?: boolean;
    notifyOnComplete?: boolean;
  }): { ok: boolean; subagentId?: string; status?: 'running'; error?: string } {
    const isAutomation = params.role === 'automation' || Boolean(params.automationRun);
    const { record } = this.deps.executeSubagentLoop({
      ...params,
      background: true,
      ...(isAutomation && params.wakeParent === undefined ? { wakeParent: false } : {}),
    });
    if (record.status === 'error') {
      return { ok: false, subagentId: record.id, error: record.error ?? 'Subagent rejected' };
    }
    this.deps.syncActiveProgress(params.conversationAgentId, { publish: true });
    return { ok: true, subagentId: record.id, status: 'running' };
  }

  async messageSubagent(params: {
    subagentId: string;
    message: string;
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    awaitResult?: boolean;
    background?: boolean;
    timeoutMs?: number;
    origin?: 'chat' | 'voice';
    voiceCallId?: string;
    bubbleApprovals?: boolean;
  }): Promise<Record<string, unknown>> {
    const live = this.deps.subagents.getSubagent(params.subagentId);
    if (live?.peerDelegation) {
      return {
        ok: false,
        error: 'Cannot resume an internal peer delegation session via MessageWorker; use message_agent(internal: true) instead.',
      };
    }
    if (live && live.status === 'running') {
      if (live.conversationAgentId !== params.conversationAgentId) {
        return { ok: false, error: 'forbidden' };
      }
      const steered = this.deps.subagents.steerSubagent(params.subagentId, params.message);
      if (params.awaitResult && steered.ok) {
        const outcome = await this.awaitSubagent(params.subagentId, params.timeoutMs, params.parentAgentId, {
          suppressWakeup: true,
        });
        return { ok: true, mode: 'steered', outcome };
      }
      return { ...steered, mode: 'steered', subagentId: params.subagentId };
    }

    const session = this.deps.db.getSubagentSession(params.subagentId);
    if (!session) {
      return { ok: false, error: `Subagent session not found: ${params.subagentId}` };
    }
    if (session.conversationAgentId !== params.conversationAgentId) {
      return { ok: false, error: 'forbidden' };
    }
    if (session.subagentType === 'peer-internal') {
      return {
        ok: false,
        error: 'Cannot resume an internal peer delegation session via MessageWorker; use message_agent(internal: true) instead.',
      };
    }
    let priorMsgs: ChatMessage[] = [];
    try {
      const parsed = JSON.parse(session.messagesJson);
      if (Array.isArray(parsed)) priorMsgs = parsed as ChatMessage[];
    } catch {
      priorMsgs = [];
    }
    priorMsgs = sanitizeWorkerMessagesForResume(priorMsgs);
    priorMsgs.push({ role: 'user', content: params.message });
    const existingWorktree: WorktreeInfo | undefined =
      session.worktreePath && session.worktreeBranch && session.baseCommit
        ? {
            worktreePath: session.worktreePath,
            branch: session.worktreeBranch,
            baseCommit: session.baseCommit,
            repoRoot: session.worktreePath,
          }
        : undefined;
    const background =
      params.background === true ||
      (params.origin === 'voice' && params.awaitResult === false);
    const isAutomation = params.role === 'automation' || Boolean(params.automationRun);
    const { record, promise } = this.deps.executeSubagentLoop({
      parentAgentId: session.parentAgentId,
      conversationAgentId: session.conversationAgentId,
      userId: params.userId,
      prompt: params.message,
      subagentType: (session.subagentType as PromptRole) || 'generalPurpose',
      ...(params.role ? { role: params.role } : {}),
      ...(params.automationRun ? { automationRun: params.automationRun } : {}),
      ...(isAutomation ? { wakeParent: false } : {}),
      background,
      bubbleApprovals: params.bubbleApprovals ?? (params.origin !== 'voice' && background === true),
      resumeSessionId: session.id,
      resumeOriginalPrompt: session.prompt,
      resumeMessages: priorMsgs,
      ...(session.model ? { pinnedModelOverride: session.model } : {}),
      ...(existingWorktree ? { existingWorktree } : {}),
      ...(params.origin ? { origin: params.origin } : {}),
      ...(params.voiceCallId ? { voiceCallId: params.voiceCallId } : {}),
    });
    if (background) {
      if (record.status !== 'error') {
        this.deps.syncActiveProgress(params.conversationAgentId, { publish: true });
      }
      return {
        ok: record.status !== 'error',
        mode: 'resumed',
        background: true,
        status: record.status,
        subagentId: record.id,
      };
    }
    const res = await promise;
    return { mode: 'resumed', ...res };
  }

  async runRalphLoop(params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    objective: string;
    acceptanceCriteria?: string;
    maxRounds?: number;
    maxTokenBudget?: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    if (this.deps.pendingWorkLedger.shuttingDown || params.signal?.aborted) {
      return { ok: false, status: 'aborted', roundsCompleted: 0, tokensUsed: 0 };
    }
    const maxRounds = Math.max(1, Math.min(64, Math.floor(params.maxRounds ?? 8)));
    const now = Date.now();
    let goal = this.deps.db.upsertAgentGoal({
      agentId: params.conversationAgentId,
      objective: params.objective,
      acceptanceCriteria: params.acceptanceCriteria ?? '',
      status: 'active',
      mode: 'ralph_fresh',
      roundsCompleted: 0,
      maxRounds,
      tokensUsed: 0,
      maxTokenBudget: params.maxTokenBudget && params.maxTokenBudget > 0 ? Math.floor(params.maxTokenBudget) : null,
      consecutiveNoProgress: 0,
      consecutiveErrors: 0,
      lastProgressFingerprint: this.deps.workingState.computeProgressFingerprint(params.conversationAgentId),
      lastHandoff: '',
      blockCode: null,
      blockReason: null,
      version: (this.deps.db.getAgentGoal(params.conversationAgentId)?.version ?? 0) + 1,
      updatedAtMs: now,
    });

    const speakerId =
      params.agentId !== params.conversationAgentId &&
      Boolean(this.deps.db.getAgentRecord(params.conversationAgentId)?.isGroup)
        ? params.agentId
        : undefined;
    for (let roundIdx = 1; roundIdx <= maxRounds; roundIdx++) {
      if (this.deps.pendingWorkLedger.shuttingDown || params.signal?.aborted) {
        return { ok: false, status: 'aborted', roundsCompleted: goal.roundsCompleted, tokensUsed: goal.tokensUsed };
      }
      const latestBeforeRound = this.deps.db.getAgentGoal(params.conversationAgentId);
      if (
        !latestBeforeRound ||
        latestBeforeRound.version !== goal.version ||
        latestBeforeRound.status !== 'active'
      ) {
        if (!latestBeforeRound) {
          return {
            ok: false,
            status: 'aborted',
            roundsCompleted: goal.roundsCompleted,
            tokensUsed: goal.tokensUsed,
            error: 'Goal was cleared concurrently',
          };
        }
        return {
          ok: latestBeforeRound.status === 'completed',
          status: latestBeforeRound.status,
          roundsCompleted: latestBeforeRound.roundsCompleted,
          tokensUsed: latestBeforeRound.tokensUsed,
          ...(latestBeforeRound.blockCode ? { blockCode: latestBeforeRound.blockCode } : {}),
          ...(latestBeforeRound.blockReason ? { blockReason: latestBeforeRound.blockReason } : {}),
          lastHandoff: latestBeforeRound.lastHandoff,
        };
      }
      const workerPrompt = buildRalphWorkerPrompt({
        objective: goal.objective,
        acceptanceCriteria: goal.acceptanceCriteria,
        roundIndex: roundIdx,
        maxRounds,
        prevHandoff: goal.lastHandoff,
        workingStateSummary: this.deps.workingState.formatForPrompt(
          params.conversationAgentId,
          speakerId ? { speakerId } : undefined,
        ),
      });
      const workerRes = await this.deps.executeSubagentLoop({
        parentAgentId: params.agentId,
        conversationAgentId: params.conversationAgentId,
        userId: params.userId,
        prompt: workerPrompt,
        subagentType: 'generalPurpose',
        ...(params.role ? { role: params.role } : {}),
        ...(params.automationRun ? { automationRun: params.automationRun } : {}),
        background: false,
        wakeParent: false,
        bubbleApprovals: false,
        attachSourceUserContext: false,
        ...(params.signal ? { signal: params.signal } : {}),
      }).promise;

      if (this.deps.pendingWorkLedger.shuttingDown || params.signal?.aborted) {
        return { ok: false, status: 'aborted', roundsCompleted: goal.roundsCompleted, tokensUsed: goal.tokensUsed };
      }

      const marker = parseGoalStatusMarker(workerRes.result);
      const fp = this.deps.workingState.computeProgressFingerprint(params.conversationAgentId);
      const decision = evaluateCircuitBreaker(goal, {
        completed: marker.completed,
        blocked: marker.blocked,
        blockReason: marker.blockReason,
        hadError: !workerRes.ok,
        tokensDelta: workerRes.tokensUsed ?? 0,
        progressFingerprint: fp,
        handoff: workerRes.result.slice(0, 4000),
      });
      const updatedGoal = this.deps.db.upsertAgentGoal({
        ...goal,
        status:
          decision.action === 'complete'
            ? 'completed'
            : decision.action === 'block'
              ? 'blocked'
              : 'active',
        roundsCompleted: decision.nextRoundsCompleted,
        tokensUsed: decision.nextTokensUsed,
        consecutiveNoProgress: decision.nextConsecutiveNoProgress,
        consecutiveErrors: decision.nextConsecutiveErrors,
        lastProgressFingerprint: fp,
        lastHandoff: workerRes.result.slice(0, 4000),
        blockCode: decision.blockCode ?? null,
        blockReason: decision.blockReason ?? null,
        version: goal.version + 1,
        updatedAtMs: Date.now(),
        expectedVersion: goal.version,
      });
      if (!updatedGoal) {
        const current = this.deps.db.getAgentGoal(params.conversationAgentId);
        if (!current) {
          return {
            ok: false,
            status: 'aborted',
            roundsCompleted: goal.roundsCompleted,
            tokensUsed: goal.tokensUsed,
            error: 'Goal was cleared concurrently',
          };
        }
        return {
          ok: current.status === 'completed',
          status: current.status,
          roundsCompleted: current.roundsCompleted,
          tokensUsed: current.tokensUsed,
          ...(current.blockCode ? { blockCode: current.blockCode } : {}),
          ...(current.blockReason ? { blockReason: current.blockReason } : {}),
          lastHandoff: current.lastHandoff,
        };
      }
      goal = updatedGoal;
      if (decision.action === 'complete') {
        return {
          ok: true,
          status: 'completed',
          roundsCompleted: goal.roundsCompleted,
          tokensUsed: goal.tokensUsed,
          lastHandoff: goal.lastHandoff,
        };
      }
      if (decision.action === 'block') {
        return {
          ok: false,
          status: 'blocked',
          roundsCompleted: goal.roundsCompleted,
          tokensUsed: goal.tokensUsed,
          blockCode: goal.blockCode,
          blockReason: goal.blockReason,
          lastHandoff: goal.lastHandoff,
        };
      }
    }
    return {
      ok: false,
      status: 'blocked',
      roundsCompleted: goal.roundsCompleted,
      tokensUsed: goal.tokensUsed,
      blockCode: 'ROUND_LIMIT_REACHED',
      lastHandoff: goal.lastHandoff,
    };
  }

  async runWorkflow(params: {
    agentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    spec: WorkflowSpec;
    signal?: AbortSignal;
  }): Promise<WorkflowResult> {
    return runDeclarativeWorkflow(
      params.spec,
      async ({ prompt, subagentType, maxSteps }) => {
        const res = await this.runSubagent({
          parentAgentId: params.agentId,
          conversationAgentId: params.conversationAgentId,
          userId: params.userId,
          prompt,
          subagentType: (subagentType === 'research' || subagentType === 'coding' ? subagentType : 'subagent') as PromptRole,
          ...(params.role ? { role: params.role } : {}),
          ...(params.automationRun ? { automationRun: params.automationRun } : {}),
          maxSteps: maxSteps ?? 12,
          fork: false,
          bubbleApprovals: false,
          attachSourceUserContext: false,
        });
        return {
          ok: res.ok,
          result: res.result,
          error: res.error,
        };
      },
      { signal: params.signal },
    );
  }

  private sweepExpiredStickyWorkers(now = Date.now()): void {
    if (now - this.lastStickySweepAtMs < WorkerDelegation.STICKY_SWEEP_INTERVAL_MS) return;
    this.lastStickySweepAtMs = now;
    const map = this.deps.workerActivity.lastStickyWorkerByConv;
    if ('pruneExpired' in map && typeof (map as { pruneExpired?: (t?: number) => number }).pruneExpired === 'function') {
      (map as { pruneExpired: (t?: number) => number }).pruneExpired(now);
      return;
    }
    for (const [key, entry] of map.entries()) {
      if (now - entry.settledAtMs > WorkerDelegation.STICKY_WORKER_TTL_MS) {
        map.delete(key);
      }
    }
  }

  getRecentStickyWorker(
    convId: string,
  ): { subagentId: string; summary: string; settledAtMs: number; worktreePath?: string } | null {
    const now = Date.now();
    this.sweepExpiredStickyWorkers(now);
    const rec = this.deps.workerActivity.lastStickyWorkerByConv.get(convId);
    if (!rec) return null;
    if (now - rec.settledAtMs > WorkerDelegation.STICKY_WORKER_TTL_MS) {
      this.deps.workerActivity.lastStickyWorkerByConv.delete(convId);
      return null;
    }
    return rec;
  }

  handOffMainTurnToBackground(params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    requireParentReport?: boolean;
    targetUserEntryId?: string;
    targetUserSeq?: number;
    targetUserPrompt?: string;
    originRequestIds?: string[];
    handoff: {
      messages: ChatMessage[];
      sentState: SentPrefixState | null;
      tools: ToolSpec[];
      routeSnapshot: TurnRouteSnapshot;
      providerId?: string;
      profileId?: string;
      model?: string;
      maxRemainingSteps: number;
    };
  }): { ok: boolean; subagentId: string; error?: string } {
    const { record } = this.deps.executeSubagentLoop({
      parentAgentId: params.parentAgentId,
      conversationAgentId: params.conversationAgentId,
      userId: params.userId,
      prompt: params.prompt,
      subagentType: 'generalPurpose',
      background: true,
      bubbleApprovals: true,
      ...(params.requireParentReport ? { requireParentReport: true } : {}),
      ...(params.targetUserEntryId ? { targetUserEntryId: params.targetUserEntryId } : {}),
      ...(params.targetUserSeq ? { targetUserSeq: params.targetUserSeq } : {}),
      ...(params.targetUserPrompt ? { targetUserPrompt: params.targetUserPrompt } : {}),
      ...(params.originRequestIds?.length ? { originRequestIds: params.originRequestIds } : {}),
      handoff: params.handoff,
    });
    if (record.status === 'error') {
      return { ok: false, subagentId: record.id, error: record.error ?? 'Worker rejected' };
    }
    this.deps.syncActiveProgress(params.conversationAgentId, { publish: true });
    return { ok: true, subagentId: record.id };
  }

  async dispatchWorkerTask(params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    prompt: string;
    subagentType: PromptRole;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    fork?: boolean;
    worktree?: boolean;
    background?: boolean;
    reuseSticky?: boolean;
    maxSteps?: number;
    bubbleApprovals?: boolean;
    sourceUserEntryId?: string;
    notifyOnComplete?: boolean;
  }): Promise<Record<string, unknown>> {
    const effectiveFork =
      typeof params.fork === 'boolean'
        ? params.fork
        : params.subagentType !== 'computerUse' && !params.reuseSticky;
    const sticky = params.reuseSticky ? this.getRecentStickyWorker(params.conversationAgentId) : null;
    if (sticky) {
      return await this.messageSubagent({
        subagentId: sticky.subagentId,
        message: params.prompt,
        parentAgentId: params.parentAgentId,
        conversationAgentId: params.conversationAgentId,
        userId: params.userId,
        ...(params.role ? { role: params.role } : {}),
        ...(params.automationRun ? { automationRun: params.automationRun } : {}),
        awaitResult: params.background === false,
        ...(params.bubbleApprovals !== undefined ? { bubbleApprovals: params.bubbleApprovals } : {}),
      });
    }

    const lockKey = params.subagentType === 'computerUse' ? `${params.userId}:desktop-gui` : null;
    if (lockKey) {
      const holder = this.deps.workerResourceLock.getHolder(lockKey);
      if (holder && this.deps.subagents.getSubagent(holder)?.status === 'running') {
        return {
          ok: false,
          status: 'locked',
          resource: 'desktop-gui',
          holderId: holder,
          error: `Shared resource "desktop-gui" is currently held by running worker ${holder}. Wait for it or pass worktree: true.`,
        };
      }
    }

    const background = params.background !== false;
    const initialImages = !effectiveFork
      ? this.deps.turnAttachments.collectRecentTurnImages(params.conversationAgentId)
      : [];
    const isAutomation = params.role === 'automation' || Boolean(params.automationRun);
    const { record, promise } = this.deps.executeSubagentLoop({
      parentAgentId: params.parentAgentId,
      conversationAgentId: params.conversationAgentId,
      userId: params.userId,
      prompt: params.prompt,
      subagentType: params.subagentType,
      ...(params.role ? { role: params.role } : {}),
      ...(params.automationRun ? { automationRun: params.automationRun } : {}),
      ...(isAutomation ? { wakeParent: false } : {}),
      background,
      bubbleApprovals: params.bubbleApprovals ?? background === true,
      ...(effectiveFork ? { fork: true } : {}),
      ...(params.worktree === true ? { worktree: true } : {}),
      ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
      ...(params.notifyOnComplete ? { notifyOnComplete: true } : {}),
      ...(initialImages.length > 0 ? { initialImages } : {}),
      ...(!effectiveFork && params.sourceUserEntryId ? { sourceUserEntryId: params.sourceUserEntryId } : {}),
    });
    if (record.status === 'error') {
      return { ok: false, subagentId: record.id, error: record.error ?? 'Worker rejected' };
    }
    if (lockKey) {
      const lockRes = this.deps.workerResourceLock.acquire(lockKey, record.id);
      if (!lockRes.acquired) {
        this.deps.subagents.abortSubagent(record.id, `Resource lock contention: ${lockKey}`);
        return { ok: false, status: 'locked', resource: 'desktop-gui', holderId: lockRes.holderId };
      }
    }
    if (!background) {
      return await promise;
    }
    this.deps.syncActiveProgress(params.conversationAgentId, { publish: true });
    return {
      ok: true,
      subagentId: record.id,
      status: 'running',
      ...(record.model ? { model: record.model } : {}),
      note: 'Worker running asynchronously in background. Reply briefly to the user and end your turn immediately; it will automatically wake you when done. Do not call MessageWorker to wait for it. Always speak to the user strictly in first person ("我" / "I") — never mention workers, subtasks, 子任务, or 我让人.',
    };
  }

  checkWorkerStatus(params: {
    parentAgentId: string;
    conversationAgentId: string;
    subagentId?: string;
  }): Record<string, unknown> {
    const now = Date.now();
    const list = this.deps.subagents
      .listSubagents(params.parentAgentId)
      .filter((r) => r.conversationAgentId === params.conversationAgentId);
    const filtered = params.subagentId ? list.filter((r) => r.id === params.subagentId) : list;
    const sticky = this.getRecentStickyWorker(params.conversationAgentId);
    return {
      ok: true,
      runningCount: filtered.filter((r) => r.status === 'running').length,
      stickyWorkerId: sticky?.subagentId ?? null,
      workers: filtered.slice(0, 12).map((r) => ({
        subagentId: r.id,
        subagentType: r.subagentType,
        status: r.status,
        model: r.model ?? null,
        stepsCompleted: r.stepsCompleted,
        elapsedSec: Math.max(0, Math.round(((r.endedAtMs ?? now) - r.startedAtMs) / 1000)),
        prompt: r.prompt.slice(0, 120),
        ...(r.error ? { error: r.error.slice(0, 300) } : {}),
        ...(r.result ? { resultPreview: r.result.slice(0, 300) } : {}),
      })),
    };
  }

  async messageWorker(params: {
    parentAgentId: string;
    conversationAgentId: string;
    userId: string;
    role?: PromptRole;
    automationRun?: AutomationRunContext;
    subagentId?: string;
    message: string;
    awaitResult?: boolean;
    timeoutMs?: number;
    bubbleApprovals?: boolean;
  }): Promise<Record<string, unknown>> {
    const targetId =
      params.subagentId ||
      this.deps.subagents
        .listRunningSubagents(params.parentAgentId)
        .find((r) => r.conversationAgentId === params.conversationAgentId)?.id ||
      this.getRecentStickyWorker(params.conversationAgentId)?.subagentId;
    if (!targetId) {
      return { ok: false, error: 'No active or recent sticky worker found for this conversation.' };
    }
    return await this.messageSubagent({
      subagentId: targetId,
      message: params.message,
      parentAgentId: params.parentAgentId,
      conversationAgentId: params.conversationAgentId,
      userId: params.userId,
      ...(params.role ? { role: params.role } : {}),
      ...(params.automationRun ? { automationRun: params.automationRun } : {}),
      awaitResult: params.awaitResult,
      timeoutMs: params.timeoutMs,
      ...(params.bubbleApprovals !== undefined ? { bubbleApprovals: params.bubbleApprovals } : {}),
    });
  }

  cancelWorker(params: {
    parentAgentId: string;
    conversationAgentId: string;
    subagentId?: string;
    reason?: string;
  }): Record<string, unknown> {
    const runningInConv = this.deps.subagents
      .listRunningSubagents(params.parentAgentId)
      .filter((r) => r.conversationAgentId === params.conversationAgentId);
    const targetId = params.subagentId || runningInConv[0]?.id;
    if (!targetId) {
      return { ok: false, status: 'not-running' };
    }
    if (params.subagentId) {
      const target = this.deps.subagents.getSubagent(params.subagentId);
      if (target && target.conversationAgentId !== params.conversationAgentId) {
        return { ok: false, subagentId: targetId, status: 'not-running' };
      }
    }
    const stopped = this.deps.subagents.abortSubagent(targetId, params.reason, params.parentAgentId);
    if (stopped) this.deps.workerResourceLock.release(targetId);
    return { ok: stopped, subagentId: targetId, status: stopped ? 'aborted' : 'not-running' };
  }

  async awaitSubagent(
    subagentId: string,
    timeoutMs?: number,
    parentAgentId?: string,
    opts?: { suppressWakeup?: boolean },
  ) {
    if (opts?.suppressWakeup) {
      this.deps.workerActivity.backgroundWakeSkip.add(subagentId);
    }
    const outcome = await this.deps.subagents.awaitSubagent(subagentId, timeoutMs, parentAgentId);
    if (!outcome && opts?.suppressWakeup) {
      // Timed out or not running/owned; allow later completion to still wake the parent.
      this.deps.workerActivity.backgroundWakeSkip.delete(subagentId);
    }
    return outcome;
  }

  steerSubagent(subagentId: string, message: string, parentAgentId?: string) {
    return this.deps.subagents.steerSubagent(subagentId, message, parentAgentId);
  }

  stopSubagent(subagentId: string, reason?: string, parentAgentId?: string): boolean {
    const ok = this.deps.subagents.abortSubagent(subagentId, reason, parentAgentId);
    if (parentAgentId) {
      this.deps.syncActiveProgress(parentAgentId, { publish: true });
    }
    return ok;
  }
}
