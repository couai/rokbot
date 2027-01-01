import path from 'node:path';
import type { AgentRecord } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import {
  createIsolatedWorktree, removeIsolatedWorktree, summarizeWorktreeDiff,
  type SubagentExecutionContext, type SubagentExecutor, type SubagentRecord, type SubagentStatus,
  type WorktreeDiffSummary, type WorktreeInfo,
} from '../engine/index.js';
import type { ChatMessage } from '../providers/types.js';
import { parseWorkerStatusMarker, resolveWorkerOutcomeStatusHint } from '../worker-wakeup-policy.js';
import type { WorkerHandle, WorkerLoopDeps, WorkerParams } from './types.js';

const MAX_CONCURRENT_SUBAGENTS_PER_PARENT = Math.max(
  1,
  Math.min(32, Number.parseInt(process.env.ROKBOT_MAX_CONCURRENT_SUBAGENTS ?? '8', 10) || 8),
);

function rejectedWorker(params: WorkerParams, reason: 'missing' | 'limit', error: string): WorkerHandle {
  const record: SubagentRecord = {
    id: `sub-${reason}-${uuid().slice(0, 8)}`,
    parentAgentId: params.parentAgentId,
    conversationAgentId: params.conversationAgentId,
    subagentType: params.subagentType,
    prompt: params.prompt,
    status: 'error',
    startedAtMs: Date.now(),
    endedAtMs: Date.now(),
    stepsCompleted: 0,
    error,
    background: params.background,
  };
  return { record, promise: Promise.resolve({ ok: false, result: '', error, subagentId: record.id }) };
}

export function admitWorker(deps: WorkerLoopDeps, params: WorkerParams) {
  const speakerId = params.peerDelegation?.targetAgentId ?? params.parentAgentId;
  const speaker = deps.db.getAgentRecord(speakerId) ?? deps.db.getAgentRecord(params.conversationAgentId);
  if (!speaker) return rejectedWorker(params, 'missing', `unknown agent: ${speakerId}`);
  if (
    !params.resumeSessionId &&
    deps.subagents.listRunningSubagents(params.parentAgentId).length >= MAX_CONCURRENT_SUBAGENTS_PER_PARENT
  ) {
    return rejectedWorker(params, 'limit',
      `Concurrent subagent limit reached (${MAX_CONCURRENT_SUBAGENTS_PER_PARENT} running for this agent). Wait for an active subagent to finish first.`,
    );
  }
  return { speaker, conv: deps.db.getAgentRecord(params.conversationAgentId) ?? speaker };
}

/** State shared by registration, per-step checkpoints and the final worker receipt. */
export const MAX_PERSISTED_WORKER_MESSAGES = 160;

/**
 * Remove orphan `role: 'tool'` messages and strip unpaired non-trailing `toolCalls`
 * after slicing a transcript tail. Preserves a trailing `assistant` message with
 * unfulfilled `toolCalls` so `sanitizeWorkerMessagesForResume` can inject cancelled
 * placeholders on resume.
 */
function sanitizeSlicedTail(tail: ChatMessage[]): ChatMessage[] {
  let start = 0;
  while (start < tail.length && tail[start]?.role === 'tool') {
    start++;
  }
  const out: ChatMessage[] = [];
  let i = start;
  while (i < tail.length) {
    const msg = tail[i]!;
    if (msg.role === 'tool') {
      i++;
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));
      const matchedTools: ChatMessage[] = [];
      const answeredIds = new Set<string>();
      let j = i + 1;
      while (j < tail.length && tail[j]?.role === 'tool') {
        const toolMsg = tail[j] as Extract<ChatMessage, { role: 'tool' }>;
        if (expectedIds.has(toolMsg.toolCallId) && !answeredIds.has(toolMsg.toolCallId)) {
          answeredIds.add(toolMsg.toolCallId);
          matchedTools.push(toolMsg);
        }
        j++;
      }
      const isTrailingBatch = j === tail.length;
      if (isTrailingBatch || answeredIds.size === expectedIds.size) {
        out.push(msg, ...matchedTools);
      } else {
        const keptCalls = msg.toolCalls.filter((tc) => answeredIds.has(tc.id));
        if (keptCalls.length > 0) {
          out.push({ ...msg, toolCalls: keptCalls }, ...matchedTools);
        } else if (msg.content.trim().length > 0 || msg.reasoning || msg.thinkingBlocks?.length) {
          const { toolCalls: _dropped, ...rest } = msg;
          out.push(rest);
        }
      }
      i = j;
      continue;
    }
    out.push(msg);
    i++;
  }
  return out;
}

/** Truncate worker transcripts for persistence while keeping all leading system messages. */
export function truncateWorkerMessagesForPersistence(
  msgs: ChatMessage[],
  maxMessages = MAX_PERSISTED_WORKER_MESSAGES,
): ChatMessage[] {
  if (msgs.length <= maxMessages) return msgs;
  let leadingSystemCount = 0;
  while (leadingSystemCount < msgs.length && msgs[leadingSystemCount]?.role === 'system') {
    leadingSystemCount++;
  }
  const tailBudget = Math.max(0, maxMessages - leadingSystemCount);
  if (tailBudget <= 0) return msgs.slice(0, leadingSystemCount);
  return [...msgs.slice(0, leadingSystemCount), ...sanitizeSlicedTail(msgs.slice(-tailBudget))];
}

/**
 * Sanitize persisted worker messages before resuming a session in `messageSubagent`:
 * drops any orphan `role: 'tool'` messages and injects cancelled placeholder `tool`
 * results for any `assistant` message with unfulfilled `toolCalls`.
 */
export function sanitizeWorkerMessagesForResume(msgs: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let i = 0;
  while (i < msgs.length) {
    const msg = msgs[i]!;
    if (msg.role === 'tool') {
      i++;
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push(msg);
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));
      const answeredIds = new Set<string>();
      let j = i + 1;
      while (j < msgs.length && msgs[j]?.role === 'tool') {
        const toolMsg = msgs[j] as Extract<ChatMessage, { role: 'tool' }>;
        if (expectedIds.has(toolMsg.toolCallId) && !answeredIds.has(toolMsg.toolCallId)) {
          answeredIds.add(toolMsg.toolCallId);
          out.push(toolMsg);
        }
        j++;
      }
      for (const tc of msg.toolCalls) {
        if (!answeredIds.has(tc.id)) {
          out.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: JSON.stringify({
              ok: false,
              cancelled: true,
              error: 'Tool execution was cancelled or interrupted before completion.',
            }),
            isError: true,
          });
        }
      }
      i = j;
      continue;
    }
    out.push(msg);
    i++;
  }
  return out;
}

export class WorkerSession {
  private readonly startedAtMs = Date.now();
  private record?: SubagentRecord;
  private worktreeDiff?: WorktreeDiffSummary;
  activeWorktree?: WorktreeInfo;
  worktreeMainWorkspaceRoot?: string;
  readonly timeoutMs: number;
  deadlineMs = 0;
  tokensUsed = 0;
  stepsCompleted = 0;
  toolCallCount = 0;
  deliveredToUser = false;
  endAfterSendToUser = false;

  constructor(
    readonly deps: WorkerLoopDeps,
    readonly params: WorkerParams,
    readonly speaker: AgentRecord,
    readonly conv: AgentRecord,
    private model: string | undefined,
  ) {
    this.activeWorktree = params.existingWorktree;
    this.timeoutMs = params.timeoutMs ?? (params.background ? 600_000 : 300_000);
  }

  run(execute: SubagentExecutor): WorkerHandle {
    const { params, conv } = this;
    const { record, promise } = this.deps.subagents.registerAndRun(
      {
        ...(params.resumeSessionId ? { id: params.resumeSessionId } : {}),
        parentAgentId: params.parentAgentId,
        conversationAgentId: conv.id,
        subagentType: params.peerDelegation ? 'peer-internal' : params.subagentType,
        prompt: params.prompt,
        model: this.model,
        background: params.background,
        ...(params.origin ? { origin: params.origin } : {}),
        ...(params.voiceCallId ? { voiceCallId: params.voiceCallId } : {}),
        ...(params.peerDelegation ? { peerDelegation: params.peerDelegation } : {}),
        ...(params.requireParentReport ? { requireParentReport: true } : {}),
        ...(params.notifyOnComplete ? { notifyOnComplete: true } : {}),
        ...(params.targetUserEntryId ? { targetUserEntryId: params.targetUserEntryId } : {}),
        ...(params.targetUserSeq ? { targetUserSeq: params.targetUserSeq } : {}),
        ...(params.targetUserPrompt ? { targetUserPrompt: params.targetUserPrompt } : {}),
        ...(params.originRequestIds?.length ? { originRequestIds: params.originRequestIds } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      },
      execute,
    );
    this.record = record;
    if (params.background) {
      if (params.wakeParent === false) {
        this.deps.workerActivity.backgroundWakeSkip.add(record.id);
      }
      const groupSpeakerIds = conv.isGroup
        ? params.peerDelegation
          ? [params.peerDelegation.callerAgentId]
          : params.parentAgentId !== conv.id
            ? [params.parentAgentId]
            : undefined
        : undefined;
      this.deps.pendingWorkLedger.armSubagent(conv.id, record.id, {
        title: params.prompt.slice(0, 120),
        prompt: params.prompt,
        subagentType: params.subagentType,
        ...(groupSpeakerIds ? { speakerIds: groupSpeakerIds } : {}),
      });
      this.deps.syncActiveProgress(conv.id, { publish: true });
    }

    const mapped = promise.then(async (outcome) => {
      if ((outcome.status === 'aborted' || outcome.status === 'error') && this.activeWorktree && !this.params.existingWorktree) {
        await this.cleanupActiveWorktree(true);
      }
      const { activeWorktree, worktreeDiff } = this;
      return {
        ok: outcome.status === 'done',
        result: outcome.result,
        ...(outcome.error ? { error: outcome.error } : {}),
        subagentId: record.id,
        tokensUsed: this.tokensUsed,
        ...(activeWorktree
          ? {
              worktreePath: activeWorktree.worktreePath,
              worktreeBranch: activeWorktree.branch,
              ...(worktreeDiff ? { changedFiles: worktreeDiff.changedFiles, diffStat: worktreeDiff.diffStat } : {}),
            }
          : {}),
      };
    });
    return { record, promise: mapped };
  }

  pinModel(model: string | undefined) {
    this.model = model;
    if (this.record) this.record.model = model;
  }

  private async cleanupActiveWorktree(force: boolean): Promise<void> {
    const wt = this.activeWorktree;
    if (!wt) return;
    const workspaceRoot = this.worktreeMainWorkspaceRoot ?? wt.repoRoot ?? wt.worktreePath;
    await removeIsolatedWorktree(workspaceRoot, wt.worktreePath, wt.branch, force).catch(() => {});
    this.activeWorktree = undefined;
    if (this.record) {
      this.deps.subagents.setWorktree(this.record.id, undefined);
    }
  }

  async prepareWorkspace(ctx: SubagentExecutionContext, boxWorkspaceRoot?: string) {
    this.deadlineMs = Date.now() + Math.max(5_000, this.timeoutMs);
    if (this.params.worktree === true && !this.activeWorktree && boxWorkspaceRoot) {
      try {
        this.activeWorktree = await createIsolatedWorktree(boxWorkspaceRoot, ctx.subagentId);
      } catch {
        // A non-git workspace can still run the worker without isolation.
      }
    }
    const { activeWorktree } = this;
    if (activeWorktree) {
      this.worktreeMainWorkspaceRoot =
        activeWorktree.repoRoot && path.resolve(activeWorktree.repoRoot) !== path.resolve(activeWorktree.worktreePath)
          ? activeWorktree.repoRoot
          : boxWorkspaceRoot;
      this.deps.subagents.setWorktree(ctx.subagentId, {
        worktreePath: activeWorktree.worktreePath,
        branch: activeWorktree.branch,
        ...(this.worktreeMainWorkspaceRoot ? { repoRoot: this.worktreeMainWorkspaceRoot } : {}),
      });
    }
  }

  persist(
    ctx: SubagentExecutionContext,
    status: SubagentStatus,
    msgs: ChatMessage[],
    extra?: { result?: string; error?: string; clearWorktree?: boolean },
  ) {
    const { params, conv, activeWorktree, model, stepsCompleted, startedAtMs, tokensUsed } = this;
    if (!this.deps.db.db.open) return;
    try {
      const persistedMsgs = truncateWorkerMessagesForPersistence(msgs);
      this.deps.db.upsertSubagentSession({
        id: ctx.subagentId,
        parentAgentId: params.parentAgentId,
        conversationAgentId: conv.id,
        subagentType: params.peerDelegation ? 'peer-internal' : params.subagentType,
        prompt: params.prompt,
        status,
        ...(model ? { model } : {}),
        messagesJson: JSON.stringify(persistedMsgs),
        ...(extra?.result !== undefined ? { result: extra.result.slice(0, 64_000) } : {}),
        ...(extra?.error !== undefined ? { error: extra.error.slice(0, 4_000) } : {}),
        stepsCompleted,
        tokensUsed,
        ...(activeWorktree
          ? {
              worktreePath: activeWorktree.worktreePath,
              worktreeBranch: activeWorktree.branch,
              baseCommit: activeWorktree.baseCommit,
            }
          : extra?.clearWorktree
            ? { clearWorktree: true }
            : {}),
        background: params.background,
        startedAtMs,
        ...(status === 'running' ? {} : { endedAtMs: Date.now() }),
      });
      if (status !== 'running') {
        const { worktrees } = this.deps.db.pruneOldSubagentSessionsWithWorktrees(params.parentAgentId, 50);
        for (const wt of worktrees) {
          void removeIsolatedWorktree(wt.worktreePath, wt.worktreePath, wt.worktreeBranch, true).catch(() => {});
        }
      }
    } catch {
      // best-effort persistence
    }
  }

  async abort(ctx: SubagentExecutionContext, messages: ChatMessage[]) {
    if (this.activeWorktree) {
      if (!this.params.existingWorktree) {
        await this.cleanupActiveWorktree(true);
      } else {
        const diff = await summarizeWorktreeDiff(this.activeWorktree.worktreePath, this.activeWorktree.baseCommit);
        if (diff.changedFiles.length === 0) {
          await this.cleanupActiveWorktree(false);
        }
      }
    }
    this.persist(ctx, 'aborted', messages, { clearWorktree: !this.activeWorktree });
    return { ok: false, result: '', aborted: true };
  }

  async fail(ctx: SubagentExecutionContext, messages: ChatMessage[], result: string, error: string) {
    if (this.activeWorktree) {
      if (!this.params.existingWorktree) {
        await this.cleanupActiveWorktree(true);
      } else {
        const diff = await summarizeWorktreeDiff(this.activeWorktree.worktreePath, this.activeWorktree.baseCommit);
        if (diff.changedFiles.length === 0) {
          await this.cleanupActiveWorktree(false);
        }
      }
    }
    this.persist(ctx, 'error', messages, { error, clearWorktree: !this.activeWorktree });
    return { ok: false, result, error, statusHint: 'failed' as const };
  }

  async finish(ctx: SubagentExecutionContext, messages: ChatMessage[], finalText: string) {
    const { activeWorktree } = this;
    if (activeWorktree) {
      const diff = await summarizeWorktreeDiff(activeWorktree.worktreePath, activeWorktree.baseCommit);
      if (ctx.signal.aborted) return this.abort(ctx, messages);
      this.worktreeDiff = diff;
      if (diff.changedFiles.length > 0) {
        this.deps.workerActivity.workerChangedFiles.set(ctx.subagentId, diff.changedFiles.slice(0, 12));
      }
      // Keep finished worktrees (including clean ones) while the session remains resumable
      // via subagent_sessions; cleanup happens on abort/fail, retention pruning, or purge.
    }
    const rawResult = finalText || 'Subagent task completed.';
    const parsedStatus = parseWorkerStatusMarker(rawResult);
    const resolvedHint = resolveWorkerOutcomeStatusHint({
      outcomeStatus: 'done',
      resultText: rawResult,
      explicitHint: parsedStatus.hint,
    });
    const result = parsedStatus.cleanedText || rawResult;
    if (this.deliveredToUser && this.params.background) {
      this.deps.workerActivity.backgroundWakeSkip.add(ctx.subagentId);
    }
    this.persist(ctx, 'done', messages, { result, clearWorktree: !this.activeWorktree });
    return { ok: true, result, ...(resolvedHint ? { statusHint: resolvedHint } : {}) };
  }
}
