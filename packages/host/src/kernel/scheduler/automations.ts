import { randomBytes } from 'node:crypto';
import type { HostDatabase } from '../../storage/db.js';
import { badRequest, notFound } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { computeNextCronRunMs, isValidCron } from './cron.js';
import { normalizeExtraAllowedTools } from '../tools/role-policy.js';
import { normalizeUnattendedPolicy, type AutomationSummaryRecord, type AutomationTriggerType } from './types.js';

type AutomationInput = Pick<AutomationSummaryRecord, 'name' | 'prompt'> &
  Partial<Pick<AutomationSummaryRecord,
    'triggerType' | 'cron' | 'timeZone' | 'scheduleMeta' | 'triggerPresentation' |
    'triggerDescription' | 'eventTrigger' | 'deliveryTarget' | 'unattendedPolicy' | 'extraAllowedTools' | 'enabled'
  >> & { schedule?: { kind?: string; cron?: string; timeZone?: string } };

export function backfillMissingNextRuns(db: HostDatabase): void {
  if (!db.db.open) return;
  try {
    const rows = db.db
      .prepare(
        `SELECT id, cron, time_zone FROM automations
           WHERE enabled = 1
             AND (trigger_type IS NULL OR trigger_type = 'cron')
             AND next_run_at_ms IS NULL
             AND cron IS NOT NULL AND cron <> ''`,
      )
      .all() as Array<{ id: string; cron: string; time_zone: string | null }>;
    if (rows.length === 0) return;
    const now = Date.now();
    const updates: Array<{ id: string; next: number }> = [];
    for (const row of rows) {
      const next = computeNextCronRunMs(String(row.cron), now, row.time_zone ? String(row.time_zone) : null);
      if (next !== null) updates.push({ id: String(row.id), next });
    }
    if (updates.length === 0) return;
    db.db.transaction(() => {
      const update = db.db.prepare('UPDATE automations SET next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?');
      for (const item of updates) {
        update.run(item.next, now, item.id);
      }
    })();
  } catch {
    // best-effort backfill; scheduler still runs if table is unavailable
  }
}

export const MAX_PLUGIN_SCHEDULES_PER_USER = 50;

export function listDueAutomations(db: HostDatabase, now: number) {
  return db.db
    .prepare(
      `SELECT * FROM automations
         WHERE enabled = 1
           AND (trigger_type IS NULL OR trigger_type = 'cron' OR trigger_type = 'plugin')
           AND next_run_at_ms IS NOT NULL
           AND next_run_at_ms <= ?`,
    )
    .all(now) as Record<string, unknown>[];
}

export function listAgentAutomations(db: HostDatabase, agentId: string, opts?: { includePlugin?: boolean }) {
  if (opts?.includePlugin) {
    return db.db
      .prepare('SELECT * FROM automations WHERE agent_id = ? ORDER BY created_at_ms ASC')
      .all(agentId) as Record<string, unknown>[];
  }
  return db.db
    .prepare("SELECT * FROM automations WHERE agent_id = ? AND (trigger_type IS NULL OR trigger_type <> 'plugin') ORDER BY created_at_ms ASC")
    .all(agentId) as Record<string, unknown>[];
}

export function listAllAutomations(db: HostDatabase, ownerUserId?: string, opts?: { includePlugin?: boolean }) {
  if (opts?.includePlugin) {
    return ownerUserId
      ? (db.db
          .prepare(
            'SELECT a.* FROM automations a JOIN agents g ON g.id = a.agent_id WHERE g.owner_user_id = ? ORDER BY a.created_at_ms ASC',
          )
          .all(ownerUserId) as Record<string, unknown>[])
      : (db.db.prepare('SELECT * FROM automations ORDER BY created_at_ms ASC').all() as Record<string, unknown>[]);
  }
  return ownerUserId
    ? (db.db
        .prepare(
          "SELECT a.* FROM automations a JOIN agents g ON g.id = a.agent_id WHERE g.owner_user_id = ? AND (a.trigger_type IS NULL OR a.trigger_type <> 'plugin') ORDER BY a.created_at_ms ASC",
        )
        .all(ownerUserId) as Record<string, unknown>[])
    : (db.db
        .prepare("SELECT * FROM automations WHERE trigger_type IS NULL OR trigger_type <> 'plugin' ORDER BY created_at_ms ASC")
        .all() as Record<string, unknown>[]);
}

export function countActivePluginSchedulesForUser(db: HostDatabase, pluginId: string, ownerUserId: string): number {
  const row = db.db
    .prepare(
      `SELECT COUNT(*) AS cnt
         FROM automations a
         JOIN agents g ON g.id = a.agent_id
        WHERE a.trigger_type = 'plugin'
          AND a.plugin_id = ?
          AND a.enabled = 1
          AND g.owner_user_id = ?`,
    )
    .get(pluginId, ownerUserId) as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function insertPluginSchedule(
  db: HostDatabase,
  params: {
    pluginId: string;
    agentId: string;
    ownerUserId: string;
    name: string;
    cron?: string;
    runAtMs?: number;
    timeZone?: string | null;
    payload?: Record<string, unknown>;
  },
): { id: string; nextRunAtMs: number; cron: string; isOneShot: boolean } {
  const count = countActivePluginSchedulesForUser(db, params.pluginId, params.ownerUserId);
  if (count >= MAX_PLUGIN_SCHEDULES_PER_USER) {
    throw badRequest(`plugin schedule quota exceeded (max ${MAX_PLUGIN_SCHEDULES_PER_USER} active schedules per user)`);
  }
  const now = Date.now();
  const cron = (params.cron ?? '').trim();
  const ownerTimeZone = db.getHostSettings(params.ownerUserId).userTimeZone?.trim();
  const timeZone = (params.timeZone ?? '').trim() || ownerTimeZone || null;
  let nextRunAtMs: number | null = null;
  let isOneShot = false;
  if (cron) {
    if (!isValidCron(cron)) {
      throw badRequest('invalid cron expression');
    }
    nextRunAtMs = computeNextCronRunMs(cron, now, timeZone);
    if (nextRunAtMs === null) {
      throw badRequest('cron expression has no upcoming run time');
    }
  } else if (typeof params.runAtMs === 'number' && Number.isFinite(params.runAtMs)) {
    if (params.runAtMs <= now - 1000) {
      throw badRequest('runAtMs / dueAt must be in the future');
    }
    nextRunAtMs = Math.floor(params.runAtMs);
    isOneShot = true;
  } else {
    throw badRequest('either cron or future runAtMs / dueAt is required');
  }
  const id = `ps-${uuid().slice(0, 12)}`;
  const payloadJson = JSON.stringify(params.payload ?? {});
  db.db
    .prepare(
      `INSERT INTO automations (
         id, agent_id, name, trigger_type, cron, time_zone,
         plugin_id, plugin_payload_json, unattended_policy,
         enabled, prompt, last_run_at_ms, next_run_at_ms, last_status, webhook_id, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, 'plugin', ?, ?, ?, ?, 'ask', 1, ?, NULL, ?, NULL, NULL, ?, ?)`,
    )
    .run(
      id,
      params.agentId,
      params.name.trim() || `${params.pluginId} schedule`,
      cron,
      timeZone,
      params.pluginId,
      payloadJson,
      `[plugin:${params.pluginId}] ${params.name.trim() || 'schedule'}`,
      nextRunAtMs,
      now,
      now,
    );
  return { id, nextRunAtMs, cron, isOneShot };
}

export function listPluginSchedules(
  db: HostDatabase,
  params: { pluginId: string; ownerUserId: string; agentId?: string },
): AutomationSummaryRecord[] {
  const rows = params.agentId
    ? (db.db
        .prepare(
          `SELECT a.* FROM automations a
             JOIN agents g ON g.id = a.agent_id
            WHERE a.trigger_type = 'plugin' AND a.plugin_id = ? AND g.owner_user_id = ? AND a.agent_id = ?
            ORDER BY a.created_at_ms DESC`,
        )
        .all(params.pluginId, params.ownerUserId, params.agentId) as Record<string, unknown>[])
    : (db.db
        .prepare(
          `SELECT a.* FROM automations a
             JOIN agents g ON g.id = a.agent_id
            WHERE a.trigger_type = 'plugin' AND a.plugin_id = ? AND g.owner_user_id = ?
            ORDER BY a.created_at_ms DESC`,
        )
        .all(params.pluginId, params.ownerUserId) as Record<string, unknown>[]);
  return rows.map(mapAutomation);
}

export function updatePluginSchedule(
  db: HostDatabase,
  params: {
    pluginId: string;
    ownerUserId: string;
    scheduleId: string;
    name?: string;
    cron?: string;
    runAtMs?: number;
    timeZone?: string | null;
    enabled?: boolean;
    payload?: Record<string, unknown>;
  },
): {
  id: string;
  agentId: string;
  name: string;
  cron: string;
  nextRunAtMs: number | null;
  isOneShot: boolean;
  enabled: boolean;
} | null {
  const row = db.db
    .prepare(
      `SELECT a.* FROM automations a
         JOIN agents g ON g.id = a.agent_id
        WHERE a.id = ? AND a.trigger_type = 'plugin' AND a.plugin_id = ? AND g.owner_user_id = ?`,
    )
    .get(params.scheduleId, params.pluginId, params.ownerUserId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const now = Date.now();
  const agentId = String(row.agent_id);
  const existingName = String(row.name ?? `${params.pluginId} schedule`);
  const nextName = params.name !== undefined ? params.name.trim() : existingName;
  if (params.name !== undefined && !nextName) {
    throw badRequest('schedule name cannot be empty');
  }

  const existingCron = String(row.cron ?? '').trim();
  const existingTimeZone = row.time_zone ? String(row.time_zone) : null;
  const ownerTimeZone = db.getHostSettings(params.ownerUserId).userTimeZone?.trim();
  const nextTimeZone =
    params.timeZone !== undefined ? ((params.timeZone ?? '').trim() || ownerTimeZone || null) : existingTimeZone;
  const existingEnabled = Boolean(row.enabled);
  const hasScheduleTimingChange = params.cron !== undefined || params.runAtMs !== undefined;
  const nextEnabled =
    params.enabled !== undefined ? Boolean(params.enabled) : hasScheduleTimingChange ? true : existingEnabled;

  if (!existingEnabled && nextEnabled) {
    const activeCount = countActivePluginSchedulesForUser(db, params.pluginId, params.ownerUserId);
    if (activeCount >= MAX_PLUGIN_SCHEDULES_PER_USER) {
      throw badRequest(`plugin schedule quota exceeded (max ${MAX_PLUGIN_SCHEDULES_PER_USER} active schedules per user)`);
    }
  }

  let nextCron = existingCron;
  let isOneShot = !nextCron;
  let nextRunAtMs: number | null =
    row.next_run_at_ms !== null && row.next_run_at_ms !== undefined ? Number(row.next_run_at_ms) : null;

  if (params.cron !== undefined) {
    const candidateCron = params.cron.trim();
    if (candidateCron) {
      if (!isValidCron(candidateCron)) {
        throw badRequest('invalid cron expression');
      }
      nextCron = candidateCron;
      isOneShot = false;
      nextRunAtMs = nextEnabled ? computeNextCronRunMs(nextCron, now, nextTimeZone) : null;
      if (nextEnabled && nextRunAtMs === null) {
        throw badRequest('cron expression has no upcoming run time');
      }
    } else if (typeof params.runAtMs === 'number' && Number.isFinite(params.runAtMs)) {
      if (params.runAtMs <= now - 1000) {
        throw badRequest('runAtMs / dueAt must be in the future');
      }
      nextCron = '';
      isOneShot = true;
      nextRunAtMs = nextEnabled ? Math.floor(params.runAtMs) : null;
    } else {
      throw badRequest('either non-empty cron or future runAtMs / dueAt is required when clearing cron');
    }
  } else if (typeof params.runAtMs === 'number' && Number.isFinite(params.runAtMs)) {
    if (params.runAtMs <= now - 1000) {
      throw badRequest('runAtMs / dueAt must be in the future');
    }
    nextCron = '';
    isOneShot = true;
    nextRunAtMs = nextEnabled ? Math.floor(params.runAtMs) : null;
  } else if (!nextEnabled) {
    nextRunAtMs = null;
  } else if (nextCron && (params.timeZone !== undefined || !existingEnabled || nextRunAtMs === null)) {
    nextRunAtMs = computeNextCronRunMs(nextCron, now, nextTimeZone);
    if (nextEnabled && nextRunAtMs === null) {
      throw badRequest('cron expression has no upcoming run time');
    }
  }

  if (nextEnabled && isOneShot && nextRunAtMs === null) {
    throw badRequest('cannot enable a one-shot schedule without a scheduled run time; supply a future runAtMs / dueAt or cron');
  }

  let existingPayload: Record<string, unknown> = {};
  try {
    if (typeof row.plugin_payload_json === 'string' && row.plugin_payload_json) {
      const parsed = JSON.parse(row.plugin_payload_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingPayload = parsed as Record<string, unknown>;
      }
    }
  } catch {
    existingPayload = {};
  }
  const mergedPayload: Record<string, unknown> = {
    ...existingPayload,
    ...(params.payload ?? {}),
  };
  if (params.name !== undefined) {
    mergedPayload.name = nextName;
    if (params.payload?.message === undefined) {
      mergedPayload.message = nextName;
    }
  }
  if (params.cron !== undefined) {
    if (nextCron) {
      mergedPayload.cron = nextCron;
      delete mergedPayload.runAtMs;
      delete mergedPayload.dueAt;
    } else {
      delete mergedPayload.cron;
    }
  } else if (typeof params.runAtMs === 'number' && Number.isFinite(params.runAtMs)) {
    delete mergedPayload.cron;
  }

  const nextPrompt =
    params.name !== undefined
      ? `[plugin:${params.pluginId}] ${nextName}`
      : String(row.prompt ?? `[plugin:${params.pluginId}] ${nextName}`);

  db.db
    .prepare(
      `UPDATE automations
          SET name = ?, cron = ?, time_zone = ?, plugin_payload_json = ?,
              prompt = ?, enabled = ?, next_run_at_ms = ?, updated_at_ms = ?
        WHERE id = ? AND agent_id = ?`,
    )
    .run(
      nextName,
      nextCron,
      nextTimeZone,
      JSON.stringify(mergedPayload),
      nextPrompt,
      nextEnabled ? 1 : 0,
      nextRunAtMs,
      now,
      params.scheduleId,
      agentId,
    );

  return {
    id: params.scheduleId,
    agentId,
    name: nextName,
    cron: nextCron,
    nextRunAtMs,
    isOneShot,
    enabled: nextEnabled,
  };
}

export function cancelPluginSchedule(
  db: HostDatabase,
  params: { pluginId: string; ownerUserId: string; scheduleId: string },
): boolean {
  const row = db.db
    .prepare(
      `SELECT a.id, a.agent_id FROM automations a
         JOIN agents g ON g.id = a.agent_id
        WHERE a.id = ? AND a.trigger_type = 'plugin' AND a.plugin_id = ? AND g.owner_user_id = ?`,
    )
    .get(params.scheduleId, params.pluginId, params.ownerUserId) as { id: string; agent_id: string } | undefined;
  if (!row) return false;
  return deleteAutomation(db, row.agent_id, row.id, { includePlugin: true });
}

export function deletePluginSchedulesForPlugin(db: HostDatabase, pluginId: string): number {
  const res = db.db
    .prepare("DELETE FROM automations WHERE trigger_type = 'plugin' AND plugin_id = ?")
    .run(pluginId);
  return res.changes;
}

export function findAutomation(db: HostDatabase, agentId: string, automationId: string) {
  return db.db
    .prepare('SELECT * FROM automations WHERE id = ? AND agent_id = ?')
    .get(automationId, agentId) as Record<string, unknown> | undefined;
}

export function insertAutomation(db: HostDatabase, agentId: string, input: AutomationInput): string {
  const now = Date.now();
  const id = uuid();
  const rawKind = input.triggerType ?? input.schedule?.kind;
  const triggerType: AutomationTriggerType =
    rawKind === 'webhook' || rawKind === 'event' || rawKind === 'manual' ? rawKind : 'cron';
  const webhookId = triggerType === 'webhook' ? uuid() : null;
  const secret = triggerType === 'webhook' ? randomBytes(32).toString('hex') : '';
  const cron = triggerType === 'cron' ? String(input.cron ?? input.schedule?.cron ?? '').trim() : '';
  const explicitTimeZone = (input.timeZone ?? input.schedule?.timeZone)?.trim();
  const ownerUserId = db.getAgentRecord(agentId)?.ownerUserId;
  const ownerTimeZone = ownerUserId ? db.getHostSettings(ownerUserId).userTimeZone?.trim() : undefined;
  const timeZone = triggerType === 'cron' ? (explicitTimeZone || ownerTimeZone || null) : (explicitTimeZone || null);
  if (triggerType === 'cron' && (!cron || !isValidCron(cron))) {
    throw badRequest('invalid cron expression');
  }
  const enabled = input.enabled !== false;
  const unattendedPolicy = normalizeUnattendedPolicy(input.unattendedPolicy);
  const extraAllowedTools = normalizeExtraAllowedTools(input.extraAllowedTools);
  const nextRunAtMs = triggerType === 'cron' && enabled ? computeNextCronRunMs(cron, now, timeZone) : null;
  if (triggerType === 'cron' && enabled && nextRunAtMs === null) {
    throw badRequest('cron expression has no upcoming run time');
  }

  const tx = db.db.transaction(() => {
    if (webhookId) {
      db.db
        .prepare(
          `INSERT INTO webhooks (id, agent_id, automation_id, name, direction, target_url, secret, enabled, created_at_ms)
             VALUES (?, ?, ?, ?, 'inbound', '', ?, 1, ?)`,
        )
        .run(webhookId, agentId, id, `${input.name} webhook`, secret, now);
    }
    db.db
      .prepare(
        `INSERT INTO automations (
             id, agent_id, name, trigger_type, cron, time_zone, schedule_meta_json,
             trigger_presentation, trigger_description, event_trigger_json, delivery_target,
             unattended_policy, extra_allowed_tools_json, enabled, prompt, last_run_at_ms, next_run_at_ms, last_status, webhook_id, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        agentId,
        input.name,
        triggerType,
        cron,
        timeZone,
        input.scheduleMeta ? JSON.stringify(input.scheduleMeta) : null,
        input.triggerPresentation ?? null,
        input.triggerDescription ?? null,
        input.eventTrigger ? JSON.stringify(input.eventTrigger) : null,
        input.deliveryTarget ?? null,
        unattendedPolicy,
        JSON.stringify(extraAllowedTools),
        enabled ? 1 : 0,
        input.prompt,
        nextRunAtMs,
        webhookId,
        now,
        now,
      );
  });
  tx();
  return id;
}

export function updateAutomation(
  db: HostDatabase,
  agentId: string,
  automationId: string,
  cur: AutomationSummaryRecord,
  patch: Partial<AutomationInput>,
  ensureWebhook: (name: string) => void,
): void {
  if (cur.triggerType === 'plugin') {
    throw notFound('Routine not found');
  }
  const now = Date.now();
  const rawKind = patch.triggerType ?? patch.schedule?.kind;
  const nextTriggerType: AutomationTriggerType =
    rawKind === 'webhook' || rawKind === 'event' || rawKind === 'manual' || rawKind === 'cron'
      ? rawKind
      : cur.triggerType;
  const explicitTimeZone = (patch.timeZone ?? patch.schedule?.timeZone)?.trim();
  const existingTimeZone = cur.timeZone?.trim();
  const ownerUserId =
    nextTriggerType === 'cron' && !explicitTimeZone && !existingTimeZone
      ? db.getAgentRecord(agentId)?.ownerUserId
      : undefined;
  const ownerTimeZone = ownerUserId ? db.getHostSettings(ownerUserId).userTimeZone?.trim() : undefined;
  const nextTimeZone = explicitTimeZone || existingTimeZone || ownerTimeZone || null;
  const nextEnabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;
  let nextCron = '';
  let nextRunAtMs: number | null = null;
  if (nextTriggerType !== 'cron') {
    nextCron = '';
    nextRunAtMs = null;
  } else {
    const candidateCron = patch.cron !== undefined ? patch.cron : patch.schedule?.cron !== undefined ? patch.schedule.cron : cur.cron;
    nextCron = candidateCron.trim();
    if (!nextCron || !isValidCron(nextCron)) {
      throw badRequest('invalid cron expression');
    }
    if (!nextEnabled) {
      nextRunAtMs = null;
    } else if (
      patch.cron !== undefined ||
      patch.schedule?.cron !== undefined ||
      patch.timeZone !== undefined ||
      cur.triggerType !== 'cron' ||
      !cur.enabled ||
      cur.nextRunAtMs === null
    ) {
      nextRunAtMs = computeNextCronRunMs(nextCron, now, nextTimeZone);
      if (nextRunAtMs === null) {
        throw badRequest('cron expression has no upcoming run time');
      }
    } else {
      nextRunAtMs = cur.nextRunAtMs ?? computeNextCronRunMs(nextCron, now, nextTimeZone);
      if (nextRunAtMs === null) {
        throw badRequest('cron expression has no upcoming run time');
      }
    }
  }

  db.db.transaction(() => {
    const switchingAwayFromWebhook = cur.triggerType === 'webhook' && nextTriggerType !== 'webhook';
    if (nextTriggerType === 'webhook') {
      ensureWebhook(patch.name ?? cur.name);
    } else if (switchingAwayFromWebhook) {
      db.db.prepare('UPDATE webhooks SET enabled = 0 WHERE automation_id = ?').run(automationId);
    }
    db.db
      .prepare(
        `UPDATE automations
           SET name = ?, trigger_type = ?, cron = ?, time_zone = ?,
               schedule_meta_json = COALESCE(?, schedule_meta_json),
               trigger_presentation = COALESCE(?, trigger_presentation),
               trigger_description = COALESCE(?, trigger_description),
               event_trigger_json = COALESCE(?, event_trigger_json),
               delivery_target = COALESCE(?, delivery_target),
               unattended_policy = COALESCE(?, unattended_policy),
               extra_allowed_tools_json = COALESCE(?, extra_allowed_tools_json),
               webhook_id = CASE WHEN ? = 1 THEN NULL ELSE webhook_id END,
               prompt = ?, enabled = ?, next_run_at_ms = ?, updated_at_ms = ?
           WHERE id = ? AND agent_id = ? AND (trigger_type IS NULL OR trigger_type <> 'plugin')`,
      )
      .run(
        patch.name ?? cur.name,
        nextTriggerType,
        nextCron,
        nextTimeZone,
        patch.scheduleMeta !== undefined ? JSON.stringify(patch.scheduleMeta) : null,
        patch.triggerPresentation ?? null,
        patch.triggerDescription ?? null,
        patch.eventTrigger !== undefined ? JSON.stringify(patch.eventTrigger) : null,
        patch.deliveryTarget ?? null,
        patch.unattendedPolicy !== undefined ? normalizeUnattendedPolicy(patch.unattendedPolicy) : null,
        patch.extraAllowedTools !== undefined ? JSON.stringify(normalizeExtraAllowedTools(patch.extraAllowedTools)) : null,
        switchingAwayFromWebhook ? 1 : 0,
        patch.prompt ?? cur.prompt,
        nextEnabled ? 1 : 0,
        nextRunAtMs,
        now,
        automationId,
        agentId,
      );
  })();
}

export function deleteAutomation(
  db: HostDatabase,
  agentId: string,
  automationId: string,
  opts?: { includePlugin?: boolean },
): boolean {
  const tx = db.db.transaction(() => {
    const existing = db.db
      .prepare('SELECT trigger_type FROM automations WHERE id = ? AND agent_id = ?')
      .get(automationId, agentId) as { trigger_type?: string | null } | undefined;
    if (!existing || (!opts?.includePlugin && existing.trigger_type === 'plugin')) {
      return { changes: 0 };
    }
    const now = Date.now();
    db.db
      .prepare(
        `UPDATE automation_runs
           SET status = 'failed', finished_at_ms = ?, duration_ms = CASE WHEN ? > started_at_ms THEN ? - started_at_ms ELSE 0 END, error = 'Automation deleted'
           WHERE automation_id = ? AND status = 'running'`,
      )
      .run(now, now, now, automationId);
    db.db.prepare('DELETE FROM webhooks WHERE automation_id = ?').run(automationId);
    return db.db
      .prepare(
        opts?.includePlugin
          ? 'DELETE FROM automations WHERE id = ? AND agent_id = ?'
          : "DELETE FROM automations WHERE id = ? AND agent_id = ? AND (trigger_type IS NULL OR trigger_type <> 'plugin')",
      )
      .run(automationId, agentId);
  });
  return tx().changes > 0;
}

export function mapAutomation(r: Record<string, unknown>): AutomationSummaryRecord {
  const rawType = String(r.trigger_type ?? 'cron');
  const triggerType: AutomationTriggerType =
    rawType === 'webhook' || rawType === 'event' || rawType === 'manual' || rawType === 'plugin' ? rawType : 'cron';
  const cron = String(r.cron ?? '');
  const timeZone = r.time_zone ? String(r.time_zone) : undefined;
  let scheduleMeta: Record<string, unknown> | undefined;
  let eventTrigger: Record<string, unknown> | undefined;
  let pluginPayload: Record<string, unknown> | undefined;
  try {
    if (typeof r.schedule_meta_json === 'string' && r.schedule_meta_json) {
      scheduleMeta = JSON.parse(r.schedule_meta_json) as Record<string, unknown>;
    }
  } catch {
    scheduleMeta = undefined;
  }
  try {
    if (typeof r.event_trigger_json === 'string' && r.event_trigger_json) {
      eventTrigger = JSON.parse(r.event_trigger_json) as Record<string, unknown>;
    }
  } catch {
    eventTrigger = undefined;
  }
  try {
    if (typeof r.plugin_payload_json === 'string' && r.plugin_payload_json) {
      const parsed = JSON.parse(r.plugin_payload_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        pluginPayload = parsed as Record<string, unknown>;
      }
    }
  } catch {
    pluginPayload = undefined;
  }
  let extraAllowedTools: string[] = [];
  try {
    if (typeof r.extra_allowed_tools_json === 'string' && r.extra_allowed_tools_json) {
      extraAllowedTools = normalizeExtraAllowedTools(JSON.parse(r.extra_allowed_tools_json));
    }
  } catch {
    extraAllowedTools = [];
  }
  const lastStatus =
    r.last_status === 'ok' || r.last_status === 'error' || r.last_status === 'running'
      ? (r.last_status as 'ok' | 'error' | 'running')
      : null;
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    name: String(r.name),
    triggerType,
    schedule: { kind: triggerType, ...(cron ? { cron } : {}), ...(timeZone ? { timeZone } : {}) },
    cron,
    ...(timeZone ? { timeZone } : {}),
    ...(scheduleMeta ? { scheduleMeta } : {}),
    ...(r.trigger_presentation ? { triggerPresentation: String(r.trigger_presentation) } : {}),
    ...(r.trigger_description ? { triggerDescription: String(r.trigger_description) } : {}),
    ...(eventTrigger ? { eventTrigger } : {}),
    ...(r.delivery_target ? { deliveryTarget: String(r.delivery_target) } : {}),
    unattendedPolicy: normalizeUnattendedPolicy(r.unattended_policy),
    ...(extraAllowedTools.length > 0 ? { extraAllowedTools } : {}),
    ...(r.plugin_id ? { pluginId: String(r.plugin_id) } : {}),
    ...(pluginPayload ? { pluginPayload } : {}),
    enabled: Boolean(r.enabled),
    prompt: String(r.prompt),
    ...(r.last_run_at_ms !== null && r.last_run_at_ms !== undefined
      ? { lastRunAt: Number(r.last_run_at_ms), lastRunAtMs: Number(r.last_run_at_ms) }
      : { lastRunAtMs: null }),
    ...(r.next_run_at_ms !== null && r.next_run_at_ms !== undefined
      ? { nextRunAt: Number(r.next_run_at_ms), nextRunAtMs: Number(r.next_run_at_ms) }
      : { nextRunAtMs: null }),
    lastStatus,
    webhook: r.webhook_id
      ? { id: String(r.webhook_id), url: `/webhooks/trigger/${String(r.webhook_id)}`, hasSecret: true }
      : undefined,
  };
}
