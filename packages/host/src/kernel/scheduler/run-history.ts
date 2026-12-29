import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';

export function insertRun(
  db: HostDatabase,
  automationId: string,
  agentId: string,
  trigger: string,
  status: string,
  startedAtMs: number,
): string {
  const runId = `run-${uuid().slice(0, 12)}`;
  if (db.db.open) {
    try {
      db.db
        .prepare(
          `INSERT INTO automation_runs (id, automation_id, agent_id, trigger, status, started_at_ms, finished_at_ms, duration_ms, error, output_preview)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '')`,
        )
        .run(runId, automationId, agentId, trigger, status, startedAtMs, status === 'running' ? null : startedAtMs, status === 'running' ? null : 0);
    } catch {
      // ignore concurrent close
    }
  }
  return runId;
}

interface RunCompletion {
  runId: string;
  automationId: string;
  agentId: string;
  automationName: string;
  startedAtMs: number;
  status: 'succeeded' | 'failed';
  errMsg?: string;
  outputPreview?: string;
  trigger?: string;
  finishedAtMs: number;
  opts: { emitNotifications?: boolean };
}

export function finishRun(db: HostDatabase, bus: EventBus, run: RunCompletion): boolean {
  if (!db.db.open) return false;
  const {
    runId, automationId, agentId, automationName, startedAtMs,
    status, errMsg, outputPreview, trigger, finishedAtMs, opts,
  } = run;
  const durationMs = Math.max(0, finishedAtMs - startedAtMs);
  const cleanPreview =
    typeof outputPreview === 'string' && outputPreview.trim()
      ? outputPreview.trim().replace(/\s+/g, ' ').slice(0, 240)
      : '';
  try {
    const res = db.db
      .prepare(
        "UPDATE automation_runs SET status = ?, finished_at_ms = ?, duration_ms = ?, error = ?, output_preview = ? WHERE id = ? AND status = 'running'",
      )
      .run(status, finishedAtMs, durationMs, errMsg ?? null, cleanPreview, runId);
    if (res.changes === 0) return false;
    const ag = db.getAgentRecord(agentId);
    if (status === 'failed' && ag && opts.emitNotifications !== false) {
      db.addTray({
        userId: ag.ownerUserId,
        agentId,
        category: 'automation_failure',
        severity: 'error',
        title: `Routine failed: ${automationName}`,
        body: errMsg || 'Execution failed',
        resourceId: automationId,
        actionLabel: 'Inspect',
        deepLink: `/agents/${agentId}/automations/${automationId}`,
      });
      bus.publish('tray', { trays: db.listTrays(ag.ownerUserId) }, { ownerUserId: ag.ownerUserId });
      const actRes = db.upsertAutomationFailureActivity({
        userId: ag.ownerUserId,
        agentId,
        automationId,
        runId,
        trigger: trigger ?? 'cron',
        title: `Routine failed: ${automationName}`,
        body: errMsg || 'Execution failed',
      });
      bus.publish(
        'activity-inbox',
        { action: actRes.action, itemId: actRes.id, agentId },
        { ownerUserId: ag.ownerUserId, agentId },
      );
    } else if (status === 'succeeded' && trigger === 'webhook' && ag) {
      publishWebhookCompletion(db, bus, ag, run, cleanPreview);
    }
    return true;
  } catch {
    // ignore concurrent DB cleanup
    return false;
  }
}

export function publishWebhookCompletion(
  db: HostDatabase,
  bus: EventBus,
  ag: { ownerUserId: string },
  run: Pick<RunCompletion, 'agentId' | 'automationId' | 'runId' | 'automationName'>,
  cleanPreview?: string,
): void {
  const { agentId, automationId, runId, automationName } = run;
  const actItem = db.createActivityItem({
    userId: ag.ownerUserId,
    agentId,
    kind: 'webhook-completed',
    title: `Webhook completed: ${automationName}`,
    body: cleanPreview || 'Inbound webhook processed.',
    payload: { automationId, runId, trigger: 'webhook' },
  });
  bus.publish(
    'activity-inbox',
    { action: 'created', itemId: actItem.id, agentId },
    { ownerUserId: ag.ownerUserId, agentId },
  );
}

export function publishRunOutcome(
  db: HostDatabase,
  bus: EventBus,
  run: { automationId: string; agentId: string },
  finalOutcome: { status: 'ok' | 'error'; lastRunAt: number },
  finishedAtMs: number,
): void {
  if (!db.db.open) return;
  try {
    db.db
      .prepare('UPDATE automations SET last_status = ?, updated_at_ms = ? WHERE id = ?')
      .run(finalOutcome.status, finishedAtMs, run.automationId);
    bus.publish(
      'automations',
      {
        agentId: run.agentId,
        automationId: run.automationId,
        lastRunAt: finalOutcome.lastRunAt,
        lastStatus: finalOutcome.status,
      },
      { agentId: run.agentId },
    );
  } catch {
    // ignore if DB closed or row deleted concurrently
  }
}

export function listRuns(db: HostDatabase, automationId: string, query: { cursor?: string; limit?: number }) {
  const limit = Math.min(200, Math.max(1, Number(query.limit ?? 30) || 30));
  const cursor = Number(query.cursor ?? 0) || 0;
  const totalRow = db.db
    .prepare('SELECT COUNT(*) AS c FROM automation_runs WHERE automation_id = ?')
    .get(automationId) as { c: number } | undefined;
  const total = Number(totalRow?.c ?? 0);
  const rows = db.db
    .prepare('SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at_ms DESC LIMIT ? OFFSET ?')
    .all(automationId, limit, cursor) as Record<string, unknown>[];
  const runs = rows.map((r) => ({
    id: String(r.id),
    automationId: String(r.automation_id),
    agentId: String(r.agent_id),
    trigger: String(r.trigger ?? 'cron'),
    status: String(r.status ?? 'succeeded'),
    startedAtMs: Number(r.started_at_ms),
    finishedAtMs: r.finished_at_ms !== null && r.finished_at_ms !== undefined ? Number(r.finished_at_ms) : null,
    durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
    error: r.error ? String(r.error) : null,
    outputPreview: String(r.output_preview ?? ''),
    entryId: r.entry_id ? String(r.entry_id) : null,
  }));
  const nextCursor = cursor + runs.length < total ? String(cursor + runs.length) : null;
  return { ok: true, runs, nextCursor, total };
}
