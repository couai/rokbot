import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import type { BackgroundJobManager, BackgroundJobSnapshot } from './engine/background-jobs.js';
import type { TurnLifecycle } from './turn-lifecycle.js';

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

export function backgroundCompletionNotice(jobs: BackgroundJobManager, job: BackgroundJobSnapshot): string {
  const tailRes = jobs.readJob(job.agentId, job.jobId, { tailLines: 30 });
  const rawTail = String(tailRes.output ?? '').trim();
  const tail = rawTail.length > 1_800 ? rawTail.slice(-1_800) : rawTail;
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

/**
 * Only a reply in a later model step can reflect a tool result. Running polls,
 * parallel sends in the same batch and internal output-tail reads don't count.
 * A new user steer discards this evidence, leaving the queued notice intact.
 */
export class BackgroundJobReports {
  private readonly reads = new Map<string, number>();

  constructor(private readonly turns: TurnLifecycle, private readonly agentId: string) {}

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
      this.reads.delete(jobId);
    }
  }
}
