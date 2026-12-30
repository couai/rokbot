import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import type { BackgroundJobManager, BackgroundJobSnapshot } from './engine/background-jobs.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { RunHiddenTurn } from './turn-queue.js';

const DEFAULT_BG_WAKEUP_WINDOW_MS = 60_000;
const DEFAULT_BG_WAKEUP_COALESCE_MS = 500;
const DEFAULT_BG_WAKEUP_COOLDOWN_COALESCE_MS = 5_000;
const MAX_TRACKED_QUEUED_BATCHES = 32;

function resolveDurationMs(explicit: number | undefined, envVal: string | undefined, fallback: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  if (envVal !== undefined && envVal.trim() !== '') {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return fallback;
}

// The activity item is independent of whether the foreground turn reports the result.
export function publishBackgroundActivity(db: HostDatabase, bus: EventBus, ownerUserId: string, job: BackgroundJobSnapshot): void {
  const act = db.createActivityItem({
    userId: ownerUserId,
    agentId: job.agentId,
    kind: job.status === 'completed' ? 'subagent-completed' : 'subagent-failed',
    title: `Background job ${job.status}: ${job.command.slice(0, 80)}`,
    body: `jobId=${job.jobId} exitCode=${job.exitCode ?? 'null'}${job.spillId ? ` spillId=${job.spillId}` : ''}`,
    payload: { jobId: job.jobId, status: job.status, exitCode: job.exitCode, spillId: job.spillId },
  });
  bus.publish(
    'activity-inbox',
    { action: 'created', itemId: act.id, agentId: job.agentId },
    { ownerUserId, agentId: job.agentId },
  );
}

function readBackgroundJobTail(jobs: BackgroundJobManager, job: BackgroundJobSnapshot): string {
  const tailRes = jobs.readJob(job.agentId, job.jobId, { tailLines: 30 });
  const rawTail = String(tailRes.output ?? '').trim();
  return rawTail.length > 1_800 ? rawTail.slice(-1_800) : rawTail;
}

export function computeBackgroundJobResultSignature(job: BackgroundJobSnapshot, rawTail: string): string {
  const normalizedTail = rawTail.trim().replace(/\s+/g, ' ').slice(-1_800);
  return `${job.status}:${job.exitCode ?? 'null'}:${normalizedTail}`;
}

export function backgroundCompletionNotice(jobs: BackgroundJobManager, job: BackgroundJobSnapshot): string {
  const tail = readBackgroundJobTail(jobs, job);
  return [
    `[Background command finished — status=${job.status}, exitCode=${job.exitCode ?? 'null'}, jobId=${job.jobId}]`,
    `Command: ${job.command.slice(0, 300)}`,
    job.spillId ? `Full output archived: spillId=${job.spillId}` : '',
    tail ? `Output tail:\n${tail}` : 'Output tail: (empty)',
    'Report the result concisely to the user in first person ("我" / "I") without mentioning internal terms like "后台任务", "worker", or "background job". If you already reported this exact completed result to the user, stay completely silent (output empty text or exact NO_REPLY).',
  ]
    .filter(Boolean)
    .join('\n');
}

interface CoalescedJobItem {
  job: BackgroundJobSnapshot;
  rawTail: string;
  signature: string;
  jobIds: string[];
}

export function formatCoalescedBackgroundCompletionNotice(jobs: BackgroundJobManager, items: CoalescedJobItem[]): string {
  if (items.length === 1 && items[0]!.jobIds.length === 1) {
    return backgroundCompletionNotice(jobs, items[0]!.job);
  }
  const totalJobs = items.reduce((sum, item) => sum + item.jobIds.length, 0);
  const sections = items.map((item, idx) => {
    const { job, rawTail, jobIds } = item;
    const dupNote = jobIds.length > 1 ? ` (${jobIds.length} identical exits: ${jobIds.slice(0, 4).join(', ')}${jobIds.length > 4 ? ', ...' : ''})` : '';
    return [
      `### Command ${idx + 1} — status=${job.status}, exitCode=${job.exitCode ?? 'null'}, jobId=${job.jobId}${dupNote}`,
      `Command: ${job.command.slice(0, 300)}`,
      job.spillId ? `Full output archived: spillId=${job.spillId}` : '',
      rawTail ? `Output tail:\n${rawTail}` : 'Output tail: (empty)',
    ]
      .filter(Boolean)
      .join('\n');
  });
  return [
    `[Background command finished — ${totalJobs} commands settled]`,
    ...sections,
    'Review the settled outputs above and reply once concisely in first person ("我" / "I") without mentioning internal terms like "后台任务", "worker", or "background job". If you already reported this exact completed result to the user, stay completely silent (output empty text or exact NO_REPLY).',
  ].join('\n\n');
}

interface AgentWakeupState {
  pending?: {
    ownerUserId: string;
    items: CoalescedJobItem[];
    timer: ReturnType<typeof setTimeout>;
    dueAtMs: number;
  };
  reportedSignatures: Map<string, number>;
  queuedBatches: Map<string, Set<string>>;
  lastWakeupAtMs: number;
  lastUserTurnAtMs: number;
}

export interface BackgroundWakeupOptions {
  windowMs?: number;
  coalesceMs?: number;
  cooldownCoalesceMs?: number;
}

/**
 * Coalesce concurrent background command exits into a single wakeup and suppress
 * unchanged/already-reported results within the dedupe window.
 */
export class BackgroundJobWakeups {
  private readonly agents = new Map<string, AgentWakeupState>();
  private readonly windowMs: number;
  private readonly coalesceMs: number;
  private readonly cooldownCoalesceMs: number;

  constructor(
    private readonly deps: {
      db: HostDatabase;
      bus: EventBus;
      jobs: BackgroundJobManager;
      turns?: TurnLifecycle;
      pendingWorkLedger: PendingWorkLedger;
      syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
      runHiddenTurn: RunHiddenTurn;
    },
    opts: BackgroundWakeupOptions = {},
  ) {
    this.windowMs = resolveDurationMs(opts.windowMs, process.env.ROKBOT_BG_WAKEUP_WINDOW_MS, DEFAULT_BG_WAKEUP_WINDOW_MS);
    this.coalesceMs = resolveDurationMs(opts.coalesceMs, process.env.ROKBOT_BG_WAKEUP_COALESCE_MS, DEFAULT_BG_WAKEUP_COALESCE_MS);
    this.cooldownCoalesceMs = resolveDurationMs(
      opts.cooldownCoalesceMs,
      process.env.ROKBOT_BG_WAKEUP_COOLDOWN_COALESCE_MS,
      DEFAULT_BG_WAKEUP_COOLDOWN_COALESCE_MS,
    );
  }

  private stateFor(agentId: string): AgentWakeupState {
    let st = this.agents.get(agentId);
    if (!st) {
      st = {
        reportedSignatures: new Map(),
        queuedBatches: new Map(),
        lastWakeupAtMs: 0,
        lastUserTurnAtMs: 0,
      };
      this.agents.set(agentId, st);
    }
    return st;
  }

  private pruneSignatures(state: AgentWakeupState, now: number): void {
    if (this.windowMs <= 0) {
      state.reportedSignatures.clear();
      return;
    }
    for (const [sig, ts] of state.reportedSignatures) {
      if (now - ts >= this.windowMs) state.reportedSignatures.delete(sig);
    }
  }

  private scheduleFlush(agentId: string, state: AgentWakeupState, delayMs: number): void {
    const pending = state.pending;
    if (!pending) return;
    if (delayMs <= 0) {
      this.flushPending(agentId);
      return;
    }
    const targetDue = Date.now() + delayMs;
    if (pending.dueAtMs > 0 && pending.dueAtMs <= targetDue) return;
    clearTimeout(pending.timer);
    pending.dueAtMs = targetDue;
    pending.timer = setTimeout(() => this.flushPending(agentId), delayMs);
    pending.timer.unref?.();
  }

  private dispatchBatch(agentId: string, ownerUserId: string, items: CoalescedJobItem[]): void {
    if (!this.deps.db.db.open || this.deps.pendingWorkLedger.shuttingDown || items.length === 0) return;
    const state = this.stateFor(agentId);
    const now = Date.now();
    state.lastWakeupAtMs = now;
    for (const item of items) {
      state.reportedSignatures.set(item.signature, now);
    }
    const allJobIds = items.flatMap((i) => i.jobIds);
    const queueKey = allJobIds.length === 1 ? allJobIds[0]! : `bg-batch-${uuid().slice(0, 12)}`;
    if (allJobIds.length > 1) {
      state.queuedBatches.set(queueKey, new Set(allJobIds));
      while (state.queuedBatches.size > MAX_TRACKED_QUEUED_BATCHES) {
        const oldestKey = state.queuedBatches.keys().next().value;
        if (!oldestKey) break;
        state.queuedBatches.delete(oldestKey);
      }
    }
    const wakeupNotice = formatCoalescedBackgroundCompletionNotice(this.deps.jobs, items);
    void this.deps.runHiddenTurn(agentId, ownerUserId, wakeupNotice, {
      role: 'parent',
      contextNotice: true,
      backgroundJobId: queueKey,
    }).catch(() => undefined);
  }

  handleJobExited(job: BackgroundJobSnapshot): void {
    if (!this.deps.db.db.open || this.deps.pendingWorkLedger.shuttingDown) return;
    const conv = this.deps.db.getAgentRecord(job.agentId);
    if (!conv) return;
    publishBackgroundActivity(this.deps.db, this.deps.bus, conv.ownerUserId, job);
    this.deps.syncActiveProgress(job.agentId, { publish: true });
    if (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'timed_out') return;

    const rawTail = readBackgroundJobTail(this.deps.jobs, job);
    const signature = computeBackgroundJobResultSignature(job, rawTail);
    const state = this.stateFor(job.agentId);
    const now = Date.now();
    this.pruneSignatures(state, now);

    if (this.windowMs > 0 && state.reportedSignatures.has(signature)) {
      return;
    }

    const otherRunning = this.deps.jobs
      .listJobs(job.agentId)
      .some((j) => j.status === 'running' && j.jobId !== job.jobId);
    const inCooldown = this.windowMs > 0 && state.lastWakeupAtMs > 0 && now - state.lastWakeupAtMs < this.windowMs;

    if (!state.pending && !otherRunning && !inCooldown) {
      this.dispatchBatch(job.agentId, conv.ownerUserId, [{ job, rawTail, signature, jobIds: [job.jobId] }]);
      return;
    }

    if (!state.pending) {
      const dummyTimer = setTimeout(() => {}, 0);
      clearTimeout(dummyTimer);
      state.pending = {
        ownerUserId: conv.ownerUserId,
        items: [],
        timer: dummyTimer,
        dueAtMs: 0,
      };
    }

    const existing = state.pending.items.find((i) => i.signature === signature);
    if (existing) {
      existing.jobIds.push(job.jobId);
    } else {
      state.pending.items.push({ job, rawTail, signature, jobIds: [job.jobId] });
    }

    const isFailure = job.status === 'failed' || job.status === 'timed_out';
    if (!otherRunning) {
      this.scheduleFlush(job.agentId, state, !inCooldown ? 0 : this.coalesceMs);
    } else {
      const delayMs = !inCooldown || isFailure ? this.coalesceMs : this.cooldownCoalesceMs;
      this.scheduleFlush(job.agentId, state, delayMs);
    }
  }

  flushPending(agentId: string): void {
    const state = this.agents.get(agentId);
    const pending = state?.pending;
    if (!state || !pending) return;
    clearTimeout(pending.timer);
    state.pending = undefined;
    if (!this.deps.db.db.open || this.deps.pendingWorkLedger.shuttingDown || pending.items.length === 0) return;
    this.dispatchBatch(agentId, pending.ownerUserId, pending.items);
  }

  hasPending(agentId: string): boolean {
    return Boolean(this.agents.get(agentId)?.pending);
  }

  getLastUserTurnAtMs(agentId: string): number {
    return this.agents.get(agentId)?.lastUserTurnAtMs ?? 0;
  }

  noteUserTurn(agentId: string): void {
    const state = this.stateFor(agentId);
    state.reportedSignatures.clear();
    state.lastWakeupAtMs = 0;
    state.lastUserTurnAtMs = Date.now();
  }

  markJobReported(agentId: string, jobId: string): void {
    const state = this.stateFor(agentId);
    const read = this.deps.jobs.readJob(agentId, jobId, { tailLines: 30 });
    if (read.ok && read.job && (read.job.status === 'completed' || read.job.status === 'failed' || read.job.status === 'timed_out')) {
      const rawTail = String(read.output ?? '').trim();
      const tail = rawTail.length > 1_800 ? rawTail.slice(-1_800) : rawTail;
      state.reportedSignatures.set(computeBackgroundJobResultSignature(read.job, tail), Date.now());
    }
    if (state.pending) {
      for (const item of state.pending.items) {
        const idx = item.jobIds.indexOf(jobId);
        if (idx >= 0) item.jobIds.splice(idx, 1);
      }
      state.pending.items = state.pending.items.filter((i) => i.jobIds.length > 0);
      if (state.pending.items.length === 0) {
        clearTimeout(state.pending.timer);
        state.pending = undefined;
      }
    }
    for (const [batchKey, ids] of state.queuedBatches) {
      if (!ids.delete(jobId)) continue;
      if (ids.size === 0) {
        state.queuedBatches.delete(batchKey);
        this.deps.turns?.cancelQueued(agentId, batchKey);
      }
    }
  }

  cancelAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    if (state.pending) {
      clearTimeout(state.pending.timer);
      state.pending = undefined;
    }
    this.agents.delete(agentId);
  }

  stop(): void {
    for (const agentId of [...this.agents.keys()]) {
      this.cancelAgent(agentId);
    }
  }
}

/**
 * Only a reply in a later model step can reflect a tool result. Running polls,
 * parallel sends in the same batch and internal output-tail reads don't count.
 * A new user steer discards this evidence, leaving the queued notice intact.
 */
export class BackgroundJobReports {
  private readonly reads = new Map<string, number>();

  constructor(
    private readonly turns: TurnLifecycle,
    private readonly agentId: string,
    private readonly onJobReported?: (jobId: string) => void,
  ) {}

  observeRead(output: Record<string, unknown> | undefined, step: number): void {
    const job = output?.job as Partial<BackgroundJobSnapshot> | undefined;
    if (output?.ok !== true || job?.agentId !== this.agentId || !job.jobId) return;
    if (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'timed_out') return;
    if (!this.reads.has(job.jobId)) this.reads.set(job.jobId, step);
  }

  delivered(step: number): void {
    for (const [jobId, readStep] of this.reads) {
      if (readStep >= step) continue;
      this.turns.cancelQueued(this.agentId, jobId);
      this.onJobReported?.(jobId);
      this.reads.delete(jobId);
    }
  }
}
