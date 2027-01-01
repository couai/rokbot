/**
 * Trimmed port of `grok-bot-harness/src/runner/subagent-runtime.ts` (from `7891cb0`)
 * with `f998b54` deltas (`subagentOwnership` cascading abort, `MessageSubagent` steering,
 * and pinned initial model semantics).
 *
 * Strips Cursor telemetry, computer-use action auditor hooks, cell-holding gates,
 * and connector scope narrowing while preserving:
 * - Foreground and async background subagent registration & execution.
 * - `awaitSubagent` with optional timeout and instant resolution if settled.
 * - `steerSubagent` queued message delivery into running subagent turns.
 * - `abortSubagent` and `abortAllForParent` cascading ownership cancellation.
 * - Per-parent retention cap (keeps all running + last 50 completed).
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { WorkerOutcomeReason } from '@rokbot/protocol';
import { removeIsolatedWorktree } from './worktree-isolation.js';

export const STOPPED_RESULT = 'The subagent was stopped before it finished.';
const MAX_COMPLETED_PER_PARENT = 50;

export type SubagentStatus = 'running' | 'done' | 'aborted' | 'error';

export interface PeerDelegationMeta {
  callerAgentId: string;
  callerAgentName: string;
  targetAgentId: string;
  targetAgentName: string;
  internal: true;
}

export interface SubagentRecord {
  id: string;
  parentAgentId: string;
  conversationAgentId: string;
  subagentType: string;
  prompt: string;
  status: SubagentStatus;
  model?: string;
  startedAtMs: number;
  endedAtMs?: number;
  stepsCompleted: number;
  result?: string;
  error?: string;
  background: boolean;
  origin?: 'chat' | 'voice';
  voiceCallId?: string;
  peerDelegation?: PeerDelegationMeta;
  requireParentReport?: boolean;
  notifyOnComplete?: boolean;
  targetUserEntryId?: string;
  targetUserSeq?: number;
  targetUserPrompt?: string;
  originRequestIds?: string[];
  signal?: AbortSignal;
}

export interface SubagentOutcome {
  id: string;
  status: Exclude<SubagentStatus, 'running'>;
  statusHint?: WorkerOutcomeReason;
  result: string;
  error?: string;
  stepsCompleted: number;
  durationMs: number;
}

export interface SubagentExecutionContext {
  subagentId: string;
  signal: AbortSignal;
  drainSteers: () => string[];
  recordStep: () => void;
}

export interface SubagentRegisterParams {
  id?: string;
  parentAgentId: string;
  conversationAgentId: string;
  subagentType: string;
  prompt: string;
  model?: string;
  background: boolean;
  origin?: 'chat' | 'voice';
  voiceCallId?: string;
  peerDelegation?: PeerDelegationMeta;
  requireParentReport?: boolean;
  notifyOnComplete?: boolean;
  targetUserEntryId?: string;
  targetUserSeq?: number;
  targetUserPrompt?: string;
  originRequestIds?: string[];
  signal?: AbortSignal;
}

export type SubagentExecutor = (ctx: SubagentExecutionContext) => Promise<{
  ok: boolean;
  result: string;
  error?: string;
  aborted?: boolean;
  statusHint?: WorkerOutcomeReason;
}>;

export class SubagentRuntime {
  private readonly registry = new Map<string, SubagentRecord>();
  private readonly byParent = new Map<string, Set<string>>();
  private readonly runningPromises = new Map<string, Promise<SubagentOutcome>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly pendingSteers = new Map<string, string[]>();
  private readonly finished = new Map<string, SubagentOutcome>();
  private readonly waiters = new Map<string, Set<(outcome: SubagentOutcome) => void>>();
  private readonly worktrees = new Map<string, { worktreePath: string; branch?: string; repoRoot?: string }>();
  private readonly onSettled?: (record: SubagentRecord, outcome: SubagentOutcome) => void;
  private readonly onPurgeAgent?: (agentId: string) => void;
  private readonly db?: Database.Database;

  constructor(
    opts: {
      onSettled?: (record: SubagentRecord, outcome: SubagentOutcome) => void;
      onPurgeAgent?: (agentId: string) => void;
      db?: Database.Database | { db: Database.Database };
    } = {},
  ) {
    this.onSettled = opts.onSettled;
    this.onPurgeAgent = opts.onPurgeAgent;
    this.db = opts.db ? ('db' in opts.db ? opts.db.db : opts.db) : undefined;
  }

  registerAndRun(
    params: SubagentRegisterParams,
    executor: SubagentExecutor,
  ): { record: SubagentRecord; promise: Promise<SubagentOutcome> } {
    const id = params.id ?? `sub-${randomUUID().slice(0, 10)}`;
    const ac = new AbortController();
    let onOuterAbort: (() => void) | undefined;
    if (params.signal) {
      if (params.signal.aborted) {
        ac.abort(params.signal.reason);
      } else {
        onOuterAbort = () => ac.abort(params.signal!.reason);
        params.signal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }
    const startedAtMs = Date.now();
    const record: SubagentRecord = {
      id,
      parentAgentId: params.parentAgentId,
      conversationAgentId: params.conversationAgentId,
      subagentType: params.subagentType,
      prompt: params.prompt,
      status: 'running',
      ...(params.model ? { model: params.model } : {}),
      startedAtMs,
      stepsCompleted: 0,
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
    };

    const prev = this.registry.get(id);
    if (prev && prev.parentAgentId !== params.parentAgentId) {
      const prevSet = this.byParent.get(prev.parentAgentId);
      if (prevSet) {
        prevSet.delete(id);
        if (prevSet.size === 0) this.byParent.delete(prev.parentAgentId);
      }
    }
    this.registry.set(id, record);
    let parentSet = this.byParent.get(params.parentAgentId);
    if (!parentSet) {
      parentSet = new Set<string>();
      this.byParent.set(params.parentAgentId, parentSet);
    }
    parentSet.add(id);
    this.abortControllers.set(id, ac);
    this.finished.delete(id);

    const ctx: SubagentExecutionContext = {
      subagentId: id,
      signal: ac.signal,
      drainSteers: () => {
        const queued = this.pendingSteers.get(id);
        if (!queued || queued.length === 0) return [];
        this.pendingSteers.delete(id);
        return queued;
      },
      recordStep: () => {
        record.stepsCompleted += 1;
      },
    };

    let rawPromise: ReturnType<SubagentExecutor>;
    try {
      rawPromise = executor(ctx);
    } catch (err) {
      rawPromise = Promise.reject(err);
    }

    const promise = rawPromise
      .then(
        (res) => {
          const isAborted = ac.signal.aborted || res.aborted === true;
          const endedAtMs = Date.now();
          const durationMs = Math.max(0, endedAtMs - startedAtMs);
          if (isAborted) {
            return this.settle(record, {
              id,
              status: 'aborted',
              result: STOPPED_RESULT,
              stepsCompleted: record.stepsCompleted,
              durationMs,
            }, endedAtMs);
          }
          if (res.ok) {
            return this.settle(record, {
              id,
              status: 'done',
              ...(res.statusHint ? { statusHint: res.statusHint } : {}),
              result: res.result,
              stepsCompleted: record.stepsCompleted,
              durationMs,
            }, endedAtMs);
          }
          return this.settle(record, {
            id,
            status: 'error',
            statusHint: 'failed',
            result: res.result,
            error: res.error ?? 'Subagent execution failed',
            stepsCompleted: record.stepsCompleted,
            durationMs,
          }, endedAtMs);
        },
        (err) => {
          const endedAtMs = Date.now();
          const durationMs = Math.max(0, endedAtMs - startedAtMs);
          if (ac.signal.aborted) {
            return this.settle(record, {
              id,
              status: 'aborted',
              result: STOPPED_RESULT,
              stepsCompleted: record.stepsCompleted,
              durationMs,
            }, endedAtMs);
          }
          const msg = err instanceof Error ? err.message : String(err);
          return this.settle(record, {
            id,
            status: 'error',
            statusHint: 'failed',
            result: '',
            error: msg,
            stepsCompleted: record.stepsCompleted,
            durationMs,
          }, endedAtMs);
        },
      )
      .finally(() => {
        if (params.signal && onOuterAbort) {
          params.signal.removeEventListener('abort', onOuterAbort);
        }
        if (this.runningPromises.get(id) === promise) {
          this.runningPromises.delete(id);
        }
        if (this.abortControllers.get(id) === ac) {
          this.abortControllers.delete(id);
        }
        this.pendingSteers.delete(id);
      });

    this.runningPromises.set(id, promise);
    return { record, promise };
  }

  private settle(record: SubagentRecord, outcome: SubagentOutcome, endedAtMs: number): SubagentOutcome {
    record.status = outcome.status;
    record.endedAtMs = endedAtMs;
    record.result = outcome.result;
    if (outcome.error !== undefined) record.error = outcome.error;

    const stillTracked = this.registry.has(record.id);
    if (stillTracked) {
      this.finished.set(record.id, outcome);
    }
    this.resolveWaiters(record.id, outcome);
    if (stillTracked) {
      this.pruneCompletedForParent(record.parentAgentId);
    }

    try {
      this.onSettled?.(record, outcome);
    } catch {
      // Never let settle observers reject subagent lifecycle promises.
    }
    return outcome;
  }

  private resolveWaiters(subagentId: string, outcome: SubagentOutcome): void {
    const resolvers = this.waiters.get(subagentId);
    if (!resolvers) return;
    this.waiters.delete(subagentId);
    for (const resolve of resolvers) {
      resolve(outcome);
    }
  }

  private pruneCompletedForParent(parentAgentId: string): void {
    const ids = this.byParent.get(parentAgentId);
    if (!ids || ids.size <= MAX_COMPLETED_PER_PARENT) return;
    const completed: SubagentRecord[] = [];
    for (const id of ids) {
      const rec = this.registry.get(id);
      if (rec && rec.status !== 'running') {
        completed.push(rec);
      }
    }
    if (completed.length <= MAX_COMPLETED_PER_PARENT) return;
    completed.sort((a, b) => (a.endedAtMs ?? a.startedAtMs) - (b.endedAtMs ?? b.startedAtMs));
    const toDrop = completed.length - MAX_COMPLETED_PER_PARENT;
    for (let i = 0; i < toDrop; i++) {
      const old = completed[i];
      if (!old) continue;
      this.registry.delete(old.id);
      this.finished.delete(old.id);
      this.worktrees.delete(old.id);
      ids.delete(old.id);
    }
    if (ids.size === 0) {
      this.byParent.delete(parentAgentId);
    }
  }

  awaitSubagent(subagentId: string, timeoutMs?: number, parentAgentId?: string): Promise<SubagentOutcome | null> {
    if (parentAgentId) {
      const rec = this.registry.get(subagentId);
      if (rec && rec.parentAgentId !== parentAgentId) return Promise.resolve(null);
    }
    const done = this.finished.get(subagentId);
    if (done !== undefined) return Promise.resolve(done);
    if (!this.runningPromises.has(subagentId)) return Promise.resolve(null);

    return new Promise<SubagentOutcome | null>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const set = this.waiters.get(subagentId) ?? new Set<(outcome: SubagentOutcome) => void>();
      this.waiters.set(subagentId, set);

      const onSettle = (outcome: SubagentOutcome) => {
        if (timer !== undefined) clearTimeout(timer);
        set.delete(onSettle);
        if (set.size === 0 && this.waiters.get(subagentId) === set) {
          this.waiters.delete(subagentId);
        }
        resolve(outcome);
      };

      set.add(onSettle);

      if (timeoutMs !== undefined && timeoutMs >= 0) {
        timer = setTimeout(() => {
          set.delete(onSettle);
          if (set.size === 0 && this.waiters.get(subagentId) === set) {
            this.waiters.delete(subagentId);
          }
          resolve(null);
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  steerSubagent(
    subagentId: string,
    message: string,
    parentAgentId?: string,
  ): { ok: boolean; queued: boolean; reason?: string } {
    const text = message.trim();
    if (!text) return { ok: false, queued: false, reason: 'Steering message cannot be empty' };
    const rec = this.registry.get(subagentId);
    if (parentAgentId && rec && rec.parentAgentId !== parentAgentId) {
      return { ok: false, queued: false, reason: 'forbidden' };
    }
    if (!rec || rec.status !== 'running' || !this.abortControllers.has(subagentId)) {
      return { ok: false, queued: false, reason: 'not-running' };
    }
    const queue = this.pendingSteers.get(subagentId) ?? [];
    queue.push(text);
    this.pendingSteers.set(subagentId, queue);
    return { ok: true, queued: true };
  }

  abortSubagent(subagentId: string, reason: string = STOPPED_RESULT, parentAgentId?: string): boolean {
    const ac = this.abortControllers.get(subagentId);
    const rec = this.registry.get(subagentId);
    if (!ac || !rec || rec.status !== 'running') {
      return false;
    }
    if (parentAgentId && rec.parentAgentId !== parentAgentId) {
      return false;
    }
    this.pendingSteers.delete(subagentId);
    ac.abort(new DOMException(reason, 'AbortError'));
    return true;
  }

  abortAllForParent(parentAgentId: string, reason: string = 'Parent run interrupted'): number {
    const ids = this.byParent.get(parentAgentId);
    if (!ids || ids.size === 0) return 0;
    let aborted = 0;
    for (const id of [...ids]) {
      const rec = this.registry.get(id);
      if (rec && rec.status === 'running') {
        if (this.abortSubagent(rec.id, reason)) {
          aborted += 1;
        }
      }
    }
    return aborted;
  }

  setWorktree(
    subagentId: string,
    info: { worktreePath: string; branch?: string; repoRoot?: string } | undefined,
  ): void {
    if (!subagentId) return;
    if (!info) {
      this.worktrees.delete(subagentId);
      return;
    }
    this.worktrees.set(subagentId, {
      worktreePath: info.worktreePath,
      ...(info.branch ? { branch: info.branch } : {}),
      ...(info.repoRoot ? { repoRoot: info.repoRoot } : {}),
    });
  }

  private purgeRecordIds(ids: Iterable<string>, abortReason: string): number {
    let purged = 0;
    for (const id of ids) {
      const rec = this.registry.get(id);
      if (rec?.status === 'running') {
        this.abortSubagent(id, abortReason);
      }
      if (rec) {
        const parentIds = this.byParent.get(rec.parentAgentId);
        if (parentIds) {
          parentIds.delete(id);
          if (parentIds.size === 0) {
            this.byParent.delete(rec.parentAgentId);
          }
        }
      }
      if (this.registry.delete(id)) {
        purged += 1;
      }
      this.finished.delete(id);
      this.pendingSteers.delete(id);
      this.resolveWaiters(id, {
        id,
        status: 'aborted',
        result: STOPPED_RESULT,
        stepsCompleted: rec?.stepsCompleted ?? 0,
        durationMs: rec ? Math.max(0, Date.now() - rec.startedAtMs) : 0,
      });
    }
    return purged;
  }

  purgeParent(parentAgentId: string): number {
    const ids = this.byParent.get(parentAgentId);
    if (!ids || ids.size === 0) {
      this.byParent.delete(parentAgentId);
      return 0;
    }
    const purged = this.purgeRecordIds([...ids], 'Parent purged');
    this.byParent.delete(parentAgentId);
    return purged;
  }

  purgeAgent(agentId: string): number {
    const targetIds: string[] = [];
    for (const rec of this.registry.values()) {
      if (rec.parentAgentId === agentId || rec.conversationAgentId === agentId) {
        targetIds.push(rec.id);
      }
    }
    const worktreesToRemove = new Map<string, { worktreePath: string; branch?: string; repoRoot?: string }>();
    for (const id of targetIds) {
      const wt = this.worktrees.get(id);
      if (wt) {
        worktreesToRemove.set(wt.worktreePath, wt);
        this.worktrees.delete(id);
      }
    }
    const purged = this.purgeRecordIds(targetIds, 'Agent deleted');
    this.byParent.delete(agentId);
    if (this.db) {
      try {
        const dbWorktrees = this.db
          .prepare(
            `SELECT worktree_path, worktree_branch FROM subagent_sessions
             WHERE (parent_agent_id = ? OR conversation_agent_id = ?) AND worktree_path IS NOT NULL`,
          )
          .all(agentId, agentId) as Array<{ worktree_path: string; worktree_branch: string | null }>;
        for (const row of dbWorktrees) {
          if (!worktreesToRemove.has(row.worktree_path)) {
            worktreesToRemove.set(row.worktree_path, {
              worktreePath: row.worktree_path,
              ...(row.worktree_branch ? { branch: row.worktree_branch } : {}),
            });
          }
        }
        this.db
          .prepare('DELETE FROM subagent_sessions WHERE parent_agent_id = ? OR conversation_agent_id = ?')
          .run(agentId, agentId);
      } catch {
        // ignore if table unavailable or DB closed
      }
    }
    for (const wt of worktreesToRemove.values()) {
      void removeIsolatedWorktree(wt.repoRoot ?? wt.worktreePath, wt.worktreePath, wt.branch, true).catch(() => {});
    }
    try {
      this.onPurgeAgent?.(agentId);
    } catch {
      // Never let purge observers throw.
    }
    return purged;
  }

  abortAllForConversation(
    conversationAgentId: string,
    reason: string = 'Conversation run interrupted',
    opts?: { excludeOrigin?: SubagentRecord['origin'] },
  ): number {
    let aborted = 0;
    for (const rec of this.registry.values()) {
      if (
        (rec.conversationAgentId === conversationAgentId || rec.parentAgentId === conversationAgentId) &&
        rec.status === 'running' &&
        (!opts?.excludeOrigin || rec.origin !== opts.excludeOrigin)
      ) {
        if (this.abortSubagent(rec.id, reason)) {
          aborted += 1;
        }
      }
    }
    return aborted;
  }

  getSubagent(subagentId: string): SubagentRecord | undefined {
    const rec = this.registry.get(subagentId);
    return rec ? { ...rec } : undefined;
  }

  listSubagents(parentAgentId: string): SubagentRecord[] {
    const ids = this.byParent.get(parentAgentId);
    if (!ids || ids.size === 0) return [];
    const out: SubagentRecord[] = [];
    for (const id of ids) {
      const rec = this.registry.get(id);
      if (rec) {
        out.push({ ...rec });
      }
    }
    return out.sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  listRunningSubagents(parentAgentId: string): SubagentRecord[] {
    return this.listSubagents(parentAgentId).filter((r) => r.status === 'running');
  }

  listRunningForConversation(
    conversationAgentId: string,
    opts?: { excludeOrigin?: SubagentRecord['origin'] },
  ): SubagentRecord[] {
    const out: SubagentRecord[] = [];
    const seen = new Set<string>();
    for (const rec of this.listRunningSubagents(conversationAgentId)) {
      if (opts?.excludeOrigin && rec.origin === opts.excludeOrigin) continue;
      seen.add(rec.id);
      out.push(rec);
    }
    for (const rec of this.registry.values()) {
      if (
        !seen.has(rec.id) &&
        rec.status === 'running' &&
        rec.conversationAgentId === conversationAgentId &&
        (!opts?.excludeOrigin || rec.origin !== opts.excludeOrigin)
      ) {
        out.push({ ...rec });
      }
    }
    return out.sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  hasRunningSubagents(parentAgentId: string): boolean {
    const ids = this.byParent.get(parentAgentId);
    if (!ids || ids.size === 0) return false;
    for (const id of ids) {
      const rec = this.registry.get(id);
      if (rec && rec.status === 'running') return true;
    }
    return false;
  }

  hasRunningInConversation(
    conversationAgentId: string,
    opts?: { excludeOrigin?: SubagentRecord['origin'] },
  ): boolean {
    for (const rec of this.registry.values()) {
      if (
        rec.status === 'running' &&
        rec.conversationAgentId === conversationAgentId &&
        (!opts?.excludeOrigin || rec.origin !== opts.excludeOrigin)
      ) {
        return true;
      }
    }
    return false;
  }

  hasRunningForConversation(
    conversationAgentId: string,
    opts?: { excludeOrigin?: SubagentRecord['origin'] },
  ): boolean {
    for (const rec of this.registry.values()) {
      if (
        rec.status === 'running' &&
        (rec.conversationAgentId === conversationAgentId || rec.parentAgentId === conversationAgentId) &&
        (!opts?.excludeOrigin || rec.origin !== opts.excludeOrigin)
      ) {
        return true;
      }
    }
    return false;
  }

  abortAll(reason: string = 'Host shutting down'): number {
    let aborted = 0;
    for (const rec of this.registry.values()) {
      if (rec.status === 'running' && this.abortSubagent(rec.id, reason)) {
        aborted += 1;
      }
    }
    return aborted;
  }

  async drainBackgroundSubagents(parentAgentId?: string): Promise<void> {
    while (true) {
      const pending: Promise<SubagentOutcome>[] = [];
      for (const [id, p] of this.runningPromises.entries()) {
        const rec = this.registry.get(id);
        if (!rec || !rec.background) continue;
        if (parentAgentId !== undefined && rec.parentAgentId !== parentAgentId) continue;
        pending.push(p);
      }
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }
}
