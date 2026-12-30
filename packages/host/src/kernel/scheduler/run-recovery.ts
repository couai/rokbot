import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';

interface RunningRow {
  id: string;
  automation_id: string;
  agent_id: string;
  trigger: string | null;
  started_at_ms: number;
  existing_automation_id: string | null;
  automation_name: string | null;
  last_run_at_ms: number | null;
}

interface RunTracking {
  isTracked: (automationId: string, runId: string) => boolean;
  hasInFlight: (automationId: string) => boolean;
  finishRun(
    runId: string, automationId: string, agentId: string, name: string, startedAtMs: number,
    status: 'failed', error: string, outputPreview: undefined, trigger: string, finishedAtMs: number,
    opts: { emitNotifications: boolean },
  ): boolean;
  onRunTimedOut?: (run: { runId: string; automationId: string; agentId: string }) => void;
}

interface TimeoutSweep {
  cutoffMs: number;
  timeoutErr: string;
  timedOutAutomationIds: Set<string>;
}

// A restart recovers all untracked runs silently. A timeout sweep only fails
// expired rows and reports them so the same tick won't start a replacement.
export function recoverUntrackedRuns(
  db: HostDatabase,
  bus: EventBus,
  now: number,
  tracking: RunTracking,
  sweep?: TimeoutSweep,
): number {
  if (!db.db.open) return 0;
  let count = 0;
  try {
    const sql = `SELECT r.id, r.automation_id, r.agent_id, r.trigger, r.started_at_ms,
                  a.id AS existing_automation_id, a.name AS automation_name, a.last_run_at_ms
           FROM automation_runs r
           LEFT JOIN automations a ON a.id = r.automation_id
           WHERE r.status = 'running'`;
    const rows = (sweep
      ? db.db.prepare(sql + ' AND r.started_at_ms <= ?').all(sweep.cutoffMs)
      : db.db.prepare(sql).all()) as RunningRow[];
    for (const row of rows) {
      const runId = String(row.id);
      const automationId = String(row.automation_id);
      if (tracking.isTracked(automationId, runId)) continue;
      const agentId = String(row.agent_id);
      const name = row.automation_name ? String(row.automation_name) : 'Routine';
      const trigger = row.trigger ? String(row.trigger) : 'cron';
      const startedAtMs = Number(row.started_at_ms);
      const finished = tracking.finishRun(
        runId,
        automationId,
        agentId,
        name,
        startedAtMs,
        'failed',
        sweep ? sweep.timeoutErr : 'Host restarted before routine run completed',
        undefined,
        trigger,
        now,
        { emitNotifications: Boolean(sweep && row.existing_automation_id) },
      );
      if (!finished) continue;
      count += 1;
      if (sweep) {
        sweep.timedOutAutomationIds.add(automationId);
        tracking.onRunTimedOut?.({ runId, automationId, agentId });
      }
      if (row.existing_automation_id && !tracking.hasInFlight(automationId) && db.db.open) {
        const upd = db.db
          .prepare("UPDATE automations SET last_status = 'error', updated_at_ms = ? WHERE id = ? AND last_status = 'running'")
          .run(now, automationId);
        if (upd.changes > 0) {
          bus.publish(
            'automations',
            {
              agentId,
              automationId,
              lastRunAt: row.last_run_at_ms !== null && row.last_run_at_ms !== undefined ? Number(row.last_run_at_ms) : startedAtMs,
              lastStatus: 'error',
            },
            { agentId },
          );
        }
      }
    }
  } catch {
    // Best-effort recovery. Keep any completed timeouts if the DB closes.
  }
  return count;
}
