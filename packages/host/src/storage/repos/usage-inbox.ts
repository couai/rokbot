import { uuid } from '../../util/ids.js';
import { safeJsonParse } from '../db-helpers.js';
import type { BoundOperation, SqliteStore } from './context.js';

interface InboxStore extends SqliteStore {
  createActivityItem: BoundOperation<typeof createActivityItem>;
}

export function recordUsage(self: InboxStore, entry: {
    id?: string;
    createdAtMs?: number;
    userId: string;
    agentId: string;
    subagentId?: string;
    providerId: string;
    profileId: string;
    model: string;
    kind?: string;
    status?: string;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    latencyMs?: number;
    ttftMs?: number;
    generationMs?: number;
    costUsd?: number;
  }): void {
  const id = entry.id || uuid();
  const createdAtMs =
    typeof entry.createdAtMs === 'number' && Number.isFinite(entry.createdAtMs)
      ? Math.floor(entry.createdAtMs)
      : Date.now();
  const subagentId = entry.subagentId?.trim() || null;
  self.db
    .prepare(
      `INSERT OR IGNORE INTO usage_ledger
       (id, user_id, agent_id, subagent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, ttft_ms, generation_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      entry.userId,
      entry.agentId,
      subagentId,
      entry.providerId,
      entry.profileId,
      entry.model,
      entry.kind ?? 'chat',
      entry.status ?? 'ok',
      entry.input,
      entry.output,
      entry.cacheRead ?? 0,
      entry.cacheWrite ?? 0,
      entry.reasoning ?? 0,
      entry.ttftMs ?? null,
      entry.generationMs ?? null,
      createdAtMs,
    );

  self.db
    .prepare(
      `INSERT OR IGNORE INTO token_usage_events
       (id, user_id, agent_id, subagent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cached_tokens, reasoning_tokens, latency_ms, ttft_ms, generation_ms, cost_usd, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      entry.userId,
      entry.agentId,
      subagentId,
      entry.providerId,
      entry.profileId,
      entry.model,
      entry.kind ?? 'chat',
      entry.status ?? 'ok',
      entry.input,
      entry.output,
      entry.cacheRead ?? 0,
      entry.reasoning ?? 0,
      entry.latencyMs ?? null,
      entry.ttftMs ?? null,
      entry.generationMs ?? null,
      entry.costUsd ?? null,
      createdAtMs,
    );
}

export function getSubagentUsageTotals(self: InboxStore, agentId: string): Map<
    string,
    {
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      requests: number;
    }
  > {
  const out = new Map<
    string,
    {
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      requests: number;
    }
  >();
  try {
    const rows = self.db
      .prepare(
        `SELECT subagent_id,
                COUNT(*) AS reqs,
                SUM(input_tokens) AS inp,
                SUM(output_tokens) AS outp,
                SUM(cached_tokens) AS cached,
                SUM(COALESCE(cost_usd, 0)) AS cost
         FROM token_usage_events
         WHERE agent_id = ? AND subagent_id IS NOT NULL AND subagent_id != ''
         GROUP BY subagent_id`,
      )
      .all(agentId) as Array<{
        subagent_id: string;
        reqs: number;
        inp: number;
        outp: number;
        cached: number;
        cost: number;
      }>;
    for (const r of rows) {
      const inputTokens = Number(r.inp ?? 0);
      const outputTokens = Number(r.outp ?? 0);
      out.set(String(r.subagent_id), {
        totalTokens: inputTokens + outputTokens,
        inputTokens,
        outputTokens,
        cachedTokens: Number(r.cached ?? 0),
        costUsd: Number(r.cost ?? 0),
        requests: Number(r.reqs ?? 0),
      });
    }
  } catch {
    // Older DB without column
  }
  return out;
}

export function createActivityItem(self: InboxStore, params: {
    userId: string;
    agentId?: string | null;
    kind: string;
    title: string;
    body?: string;
    payload?: Record<string, unknown>;
  }) {
  const id = `act-${uuid().slice(0, 12)}`;
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO activity_inbox
       (id, user_id, agent_id, kind, title, body, status, payload_json, read_at_ms, resolved_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'unread', ?, NULL, NULL, ?, ?)`,
    )
    .run(id, params.userId, params.agentId ?? null, params.kind, params.title, params.body ?? '', JSON.stringify(params.payload ?? {}), now, now);
  return {
    id,
    userId: params.userId,
    agentId: params.agentId ?? null,
    kind: params.kind,
    title: params.title,
    body: params.body ?? '',
    status: 'unread',
    payload: params.payload ?? {},
    readAtMs: null,
    resolvedAtMs: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export function upsertAutomationFailureActivity(self: InboxStore, params: {
    userId: string;
    agentId: string;
    automationId: string;
    runId: string;
    trigger: string;
    title: string;
    body: string;
  }): { id: string; action: 'created' | 'updated' } {
  const rows = self.db
    .prepare(
      `SELECT id, payload_json FROM activity_inbox
       WHERE user_id = ? AND agent_id = ? AND kind = 'automation-failed' AND status = 'unread'
       ORDER BY created_at_ms DESC, rowid DESC`,
    )
    .all(params.userId, params.agentId) as Array<{ id: string; payload_json: string | null }>;
  const matched = rows.filter(
    (r) => safeJsonParse<Record<string, unknown>>(String(r.payload_json ?? '{}'), {}).automationId === params.automationId,
  );
  if (matched.length > 0) {
    const now = Date.now();
    const keep = matched[0]!;
    const keepId = String(keep.id);
    const prev = safeJsonParse<Record<string, unknown>>(String(keep.payload_json ?? '{}'), {});
    const prevCount =
      typeof prev.failureCount === 'number' && Number.isFinite(prev.failureCount) && prev.failureCount >= 1
        ? Math.floor(prev.failureCount)
        : 1;
    const nextPayload = {
      automationId: params.automationId,
      runId: params.runId,
      trigger: params.trigger,
      failureCount: prevCount + 1,
    };
    self.db
      .prepare(
        `UPDATE activity_inbox
         SET title = ?, body = ?, payload_json = ?, created_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(params.title, params.body, JSON.stringify(nextPayload), now, now, keepId, params.userId);
    if (matched.length > 1) {
      const markDupRead = self.db.prepare(
        `UPDATE activity_inbox
         SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ?
         WHERE id = ? AND user_id = ?`,
      );
      for (const dup of matched.slice(1)) {
        markDupRead.run(now, now, String(dup.id), params.userId);
      }
    }
    return { id: keepId, action: 'updated' };
  }
  const created = self.createActivityItem({
    userId: params.userId,
    agentId: params.agentId,
    kind: 'automation-failed',
    title: params.title,
    body: params.body,
    payload: {
      automationId: params.automationId,
      runId: params.runId,
      trigger: params.trigger,
      failureCount: 1,
    },
  });
  return { id: created.id, action: 'created' };
}

export function listActivityInbox(self: InboxStore, userId: string, opts: { status?: string; unreadOnly?: boolean; agentId?: string; limit?: number } = {}) {
  const cap = Math.max(1, Math.min(200, opts.limit ?? 50));
  const where: string[] = ['user_id = ?'];
  const params: unknown[] = [userId];
  const effectiveStatus = opts.status ?? (opts.unreadOnly === true ? 'unread' : undefined);
  if (effectiveStatus === 'unread' || effectiveStatus === 'read' || effectiveStatus === 'resolved') {
    where.push('status = ?');
    params.push(effectiveStatus);
  } else if (effectiveStatus === 'unresolved') {
    where.push("status != 'resolved'");
  }
  if (opts.agentId) {
    where.push('agent_id = ?');
    params.push(opts.agentId);
  }
  const rows = self.db
    .prepare(`SELECT * FROM activity_inbox WHERE ${where.join(' AND ')} ORDER BY created_at_ms DESC LIMIT ?`)
    .all(...params, cap) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    agentId: r.agent_id ? String(r.agent_id) : null,
    kind: String(r.kind),
    title: String(r.title),
    body: String(r.body ?? ''),
    status: String(r.status),
    payload: safeJsonParse<Record<string, unknown>>(String(r.payload_json ?? '{}'), {}),
    readAtMs: r.read_at_ms !== null && r.read_at_ms !== undefined ? Number(r.read_at_ms) : null,
    resolvedAtMs: r.resolved_at_ms !== null && r.resolved_at_ms !== undefined ? Number(r.resolved_at_ms) : null,
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  }));
}

export function markActivityRead(self: InboxStore, userId: string, itemId?: string): number {
  const now = Date.now();
  if (itemId) {
    return self.db
      .prepare("UPDATE activity_inbox SET status = CASE WHEN status = 'unread' THEN 'read' ELSE status END, read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE id = ? AND user_id = ?")
      .run(now, now, itemId, userId).changes;
  }
  return self.db
    .prepare("UPDATE activity_inbox SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE user_id = ? AND status = 'unread'")
    .run(now, now, userId).changes;
}

export function resolveActivityItem(self: InboxStore, userId: string, itemId: string, resolution?: string): boolean {
  const now = Date.now();
  const row = self.db
    .prepare('SELECT payload_json FROM activity_inbox WHERE id = ? AND user_id = ?')
    .get(itemId, userId) as { payload_json: string } | undefined;
  if (!row) return false;
  const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
  if (resolution) payload.resolution = resolution;
  self.db
    .prepare("UPDATE activity_inbox SET status = 'resolved', read_at_ms = COALESCE(read_at_ms, ?), resolved_at_ms = ?, payload_json = ?, updated_at_ms = ? WHERE id = ? AND user_id = ?")
    .run(now, now, JSON.stringify(payload), now, itemId, userId);
  return true;
}

export function updateActivityPayload(self: InboxStore, userId: string, itemId: string, patch: Record<string, unknown>): boolean {
  const now = Date.now();
  const row = self.db
    .prepare('SELECT payload_json FROM activity_inbox WHERE id = ? AND user_id = ?')
    .get(itemId, userId) as { payload_json: string } | undefined;
  if (!row) return false;
  const payload = { ...safeJsonParse<Record<string, unknown>>(row.payload_json, {}), ...patch };
  self.db
    .prepare('UPDATE activity_inbox SET payload_json = ?, updated_at_ms = ? WHERE id = ? AND user_id = ?')
    .run(JSON.stringify(payload), now, itemId, userId);
  return true;
}

export function markAgentActivityRead(self: InboxStore, userId: string, agentId: string, opts?: { includeApprovals?: boolean }): number {
  const now = Date.now();
  if (opts?.includeApprovals) {
    return self.db
      .prepare(
        "UPDATE activity_inbox SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE user_id = ? AND agent_id = ? AND status = 'unread'",
      )
      .run(now, now, userId, agentId).changes;
  }
  return self.db
    .prepare(
      "UPDATE activity_inbox SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE user_id = ? AND agent_id = ? AND status = 'unread' AND kind != 'approval-needed'",
    )
    .run(now, now, userId, agentId).changes;
}

export function resolveApprovalActivityItems(self: InboxStore, userId: string, agentId: string, entryId?: string, resolution?: string): number {
  const now = Date.now();
  const rows = self.db
    .prepare(
      "SELECT id, payload_json FROM activity_inbox WHERE user_id = ? AND agent_id = ? AND kind = 'approval-needed' AND status != 'resolved'",
    )
    .all(userId, agentId) as Array<{ id: string; payload_json: string }>;
  let updated = 0;
  for (const row of rows) {
    const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
    if (entryId && typeof payload.entryId === 'string' && payload.entryId !== entryId) {
      continue;
    }
    if (resolution) payload.resolution = resolution;
    const res = self.db
      .prepare(
        "UPDATE activity_inbox SET status = 'resolved', read_at_ms = COALESCE(read_at_ms, ?), resolved_at_ms = COALESCE(resolved_at_ms, ?), payload_json = ?, updated_at_ms = ? WHERE id = ? AND user_id = ?",
      )
      .run(now, now, JSON.stringify(payload), now, row.id, userId);
    updated += res.changes;
  }
  return updated;
}

export function reconcileStaleApprovalActivities(self: InboxStore): number {
  const now = Date.now();
  const rows = self.db
    .prepare("SELECT id, agent_id, payload_json FROM activity_inbox WHERE kind = 'approval-needed' AND status != 'resolved'")
    .all() as Array<{ id: string; agent_id: string | null; payload_json: string }>;
  let resolved = 0;
  for (const row of rows) {
    const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
    const entryId = typeof payload.entryId === 'string' ? payload.entryId : '';
    let stillPending = false;
    if (row.agent_id && entryId) {
      const apr = self.db
        .prepare('SELECT status, expires_at_ms FROM approvals WHERE agent_id = ? AND entry_id = ?')
        .get(row.agent_id, entryId) as { status?: string; expires_at_ms?: number | null } | undefined;
      if (apr && apr.status === 'pending' && (apr.expires_at_ms == null || Number(apr.expires_at_ms) > now)) {
        stillPending = true;
      }
    }
    if (!stillPending) {
      payload.resolution = payload.resolution ?? 'expired';
      const res = self.db
        .prepare(
          "UPDATE activity_inbox SET status = 'resolved', read_at_ms = COALESCE(read_at_ms, ?), resolved_at_ms = COALESCE(resolved_at_ms, ?), payload_json = ?, updated_at_ms = ? WHERE id = ?",
        )
        .run(now, now, JSON.stringify(payload), now, row.id);
      resolved += res.changes;
    }
  }
  return resolved;
}

export function setActivityItemState(self: InboxStore, userId: string, itemId: string, state: 'unread' | 'read' | 'resolved', resolution?: string) {
  const now = Date.now();
  const row = self.db
    .prepare('SELECT * FROM activity_inbox WHERE id = ? AND user_id = ?')
    .get(itemId, userId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const payload = safeJsonParse<Record<string, unknown>>(String(row.payload_json ?? '{}'), {});
  if (resolution !== undefined && resolution.trim()) {
    payload.resolution = resolution.trim().slice(0, 500);
  }
  const readAtMs =
    state === 'unread'
      ? null
      : row.read_at_ms !== null && row.read_at_ms !== undefined
        ? Number(row.read_at_ms)
        : now;
  const resolvedAtMs = state === 'resolved' ? now : null;
  self.db
    .prepare(
      `UPDATE activity_inbox
       SET status = ?, read_at_ms = ?, resolved_at_ms = ?, payload_json = ?, updated_at_ms = ?
       WHERE id = ? AND user_id = ?`,
    )
    .run(state, readAtMs, resolvedAtMs, JSON.stringify(payload), now, itemId, userId);
  const updated = self.db
    .prepare('SELECT * FROM activity_inbox WHERE id = ? AND user_id = ?')
    .get(itemId, userId) as Record<string, unknown> | undefined;
  if (!updated) return null;
  return {
    id: String(updated.id),
    userId: String(updated.user_id),
    agentId: updated.agent_id ? String(updated.agent_id) : null,
    kind: String(updated.kind),
    title: String(updated.title),
    body: String(updated.body ?? ''),
    status: String(updated.status),
    payload: safeJsonParse<Record<string, unknown>>(String(updated.payload_json ?? '{}'), {}),
    readAtMs: updated.read_at_ms !== null && updated.read_at_ms !== undefined ? Number(updated.read_at_ms) : null,
    resolvedAtMs: updated.resolved_at_ms !== null && updated.resolved_at_ms !== undefined ? Number(updated.resolved_at_ms) : null,
    createdAtMs: Number(updated.created_at_ms),
    updatedAtMs: Number(updated.updated_at_ms),
  };
}

export function recordSecurityAudit(self: InboxStore, entry: {
    eventType: string;
    actorUserId?: string | null;
    actorDeviceId?: string | null;
    remoteIp?: string | null;
    targetId?: string | null;
    outcome?: string;
    detail?: Record<string, unknown>;
  }): void {
  try {
    self.db
      .prepare(
        `INSERT INTO security_audit_logs
         (id, event_type, actor_user_id, actor_device_id, remote_ip, target_id, outcome, detail_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uuid(),
        entry.eventType,
        entry.actorUserId ?? null,
        entry.actorDeviceId ?? null,
        entry.remoteIp ?? null,
        entry.targetId ?? null,
        entry.outcome ?? 'ok',
        JSON.stringify(entry.detail ?? {}),
        Date.now(),
      );
  } catch {
    // avoid cascading failure inside error paths
  }
}

export function listSecurityAuditLogs(self: InboxStore, limit = 100, eventType?: string): Array<{
    id: string;
    eventType: string;
    actorUserId: string | null;
    actorDeviceId: string | null;
    remoteIp: string | null;
    targetId: string | null;
    outcome: string;
    detail: Record<string, unknown>;
    createdAtMs: number;
  }> {
  const safeLimit = Math.max(1, Math.min(500, limit));
  const rows = (
    eventType
      ? self.db
          .prepare(
            'SELECT * FROM security_audit_logs WHERE event_type = ? ORDER BY created_at_ms DESC LIMIT ?',
          )
          .all(eventType, safeLimit)
      : self.db.prepare('SELECT * FROM security_audit_logs ORDER BY created_at_ms DESC LIMIT ?').all(safeLimit)
  ) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    eventType: String(r.event_type),
    actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
    actorDeviceId: r.actor_device_id ? String(r.actor_device_id) : null,
    remoteIp: r.remote_ip ? String(r.remote_ip) : null,
    targetId: r.target_id ? String(r.target_id) : null,
    outcome: String(r.outcome),
    detail: (() => {
      try {
        const parsed = typeof r.detail_json === 'string' ? JSON.parse(r.detail_json) : null;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    })(),
    createdAtMs: Number(r.created_at_ms),
  }));
}
