import {
  cancelPluginSchedule,
  insertPluginSchedule,
  listPluginSchedules,
  updatePluginSchedule,
} from '../kernel/scheduler/automations.js';
import type { HostDatabase } from '../storage/db.js';
import type { PluginTriggerEngine } from './triggers.js';
import {
  canPluginReadSchedules,
  canPluginWriteSchedules,
  normalizePluginPermissions,
  type InstalledPluginRecord,
  type PluginDeclarativeScheduleHandler,
} from './types.js';

export const SCHEDULE_READ_OPS = new Set<string>(['schedule.list']);
export const SCHEDULE_WRITE_OPS = new Set<string>(['schedule.create', 'schedule.update', 'schedule.cancel']);

export function parseScheduleRunAtMs(args: Record<string, unknown>, handler: PluginDeclarativeScheduleHandler): number | undefined {
  const runAtKey = handler.runAtField ?? 'runAtMs';
  const rawRunAt = args[runAtKey];
  if (typeof rawRunAt === 'number' && Number.isFinite(rawRunAt)) {
    return rawRunAt;
  }
  const dueKey = handler.dueAtField ?? 'dueAt';
  const rawDue = args[dueKey];
  if (typeof rawDue === 'string' && rawDue.trim()) {
    const parsed = Date.parse(rawDue.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof rawDue === 'number' && Number.isFinite(rawDue)) {
    return rawDue;
  }
  return undefined;
}

export function ensurePluginScheduleTrigger(params: {
  triggers: PluginTriggerEngine | undefined;
  plugin: InstalledPluginRecord;
  agentId: string;
  ownerUserId: string;
  role: 'admin' | 'member';
}): void {
  const { triggers, plugin, agentId, ownerUserId, role } = params;
  if (!triggers) return;
  const perms = normalizePluginPermissions(plugin.manifest?.permissions);
  if (!perms.botWake && !perms.notifications) return;
  const triggerId = `psch-${plugin.id}-${agentId}`.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
  const existing = triggers
    .listTriggers({ pluginId: plugin.id, userId: ownerUserId, role })
    .find((t) => t.id === triggerId);
  if (existing) return;
  const action = perms.botWake && perms.notifications ? 'both' : perms.botWake ? 'wake' : 'notify';
  try {
    triggers.createTrigger(
      {
        id: triggerId,
        name: `${plugin.name} schedule`,
        pluginId: plugin.id,
        events: ['plugin.schedule'],
        action,
        agentId,
        titleTemplate: '{{name}}',
        promptTemplate: '[Plugin schedule: {{name}}]\n{{message}}',
        oneShot: false,
      },
      { userId: ownerUserId, role },
    );
  } catch {
    // non-fatal if trigger creation fails (e.g. duplicate race)
  }
}

export function executeDeclarativeScheduleHandler(params: {
  db: HostDatabase;
  triggers?: PluginTriggerEngine;
  plugin: InstalledPluginRecord;
  handler: PluginDeclarativeScheduleHandler;
  args: Record<string, unknown>;
  userId?: string;
  agentId?: string;
}): { output: Record<string, unknown>; isError?: boolean; code?: string } {
  const { db, triggers, plugin, handler, args } = params;
  const userId = params.userId?.trim() || '';
  if (!userId) {
    return {
      output: { ok: false, code: 'AUTH_REQUIRED', error: 'User context is required for plugin schedules' },
      isError: true,
      code: 'AUTH_REQUIRED',
    };
  }
  const role = db.getUserById(userId)?.role ?? 'member';
  const op = handler.op;
  const isRead = SCHEDULE_READ_OPS.has(op);
  if (isRead && !canPluginReadSchedules(plugin.manifest)) {
    return {
      output: {
        ok: false,
        code: 'PLUGIN_PERMISSION_DENIED',
        error: `Plugin "${plugin.id}" lacks schedules:read permission`,
      },
      isError: true,
      code: 'PLUGIN_PERMISSION_DENIED',
    };
  }
  if (!isRead && !canPluginWriteSchedules(plugin.manifest)) {
    return {
      output: {
        ok: false,
        code: 'PLUGIN_PERMISSION_DENIED',
        error: `Plugin "${plugin.id}" lacks schedules:write permission`,
      },
      isError: true,
      code: 'PLUGIN_PERMISSION_DENIED',
    };
  }

  try {
    if (op === 'schedule.list') {
      const requestedAgentId = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : undefined;
      if (requestedAgentId && !db.canUserAccessAgent(userId, role, requestedAgentId)) {
        return {
          output: { ok: false, code: 'AGENT_ACCESS_DENIED', error: `Access denied to agent "${requestedAgentId}"` },
          isError: true,
          code: 'AGENT_ACCESS_DENIED',
        };
      }
      const schedules = listPluginSchedules(db, {
        pluginId: plugin.id,
        ownerUserId: userId,
        agentId: requestedAgentId,
      });
      return { output: { ok: true, schedules } };
    }

    if (op === 'schedule.create') {
      const targetAgentId =
        typeof args.agentId === 'string' && args.agentId.trim()
          ? args.agentId.trim()
          : (params.agentId?.trim() || '');
      if (!targetAgentId) {
        return {
          output: { ok: false, code: 'INVALID_AGENT', error: 'agentId is required for schedule.create' },
          isError: true,
          code: 'INVALID_AGENT',
        };
      }
      if (!db.canUserAccessAgent(userId, role, targetAgentId)) {
        return {
          output: { ok: false, code: 'AGENT_ACCESS_DENIED', error: `Access denied to agent "${targetAgentId}"` },
          isError: true,
          code: 'AGENT_ACCESS_DENIED',
        };
      }
      const nameKey = handler.nameField ?? 'title';
      const name = String(args[nameKey] ?? args.name ?? args.title ?? `${plugin.name} reminder`).trim() || `${plugin.name} reminder`;
      const cronKey = handler.cronField ?? 'cron';
      const cron = typeof args[cronKey] === 'string' ? String(args[cronKey]).trim() : undefined;
      const runAtMs = cron ? undefined : parseScheduleRunAtMs(args, handler);
      const tzKey = handler.timeZoneField ?? 'timeZone';
      const timeZone = typeof args[tzKey] === 'string' && String(args[tzKey]).trim() ? String(args[tzKey]).trim() : null;

      const payload: Record<string, unknown> = { name, message: name };
      if (handler.payloadFields && handler.payloadFields.length > 0) {
        for (const f of handler.payloadFields) {
          if (args[f] !== undefined) payload[f] = args[f];
        }
      } else {
        for (const [k, v] of Object.entries(args)) {
          if (v !== undefined) payload[k] = v;
        }
      }

      const created = insertPluginSchedule(db, {
        pluginId: plugin.id,
        agentId: targetAgentId,
        ownerUserId: userId,
        name,
        cron,
        runAtMs,
        timeZone,
        payload,
      });
      if (handler.autoRegisterTrigger !== false) {
        ensurePluginScheduleTrigger({ triggers, plugin, agentId: targetAgentId, ownerUserId: userId, role });
      }
      return {
        output: {
          ok: true,
          id: created.id,
          scheduleId: created.id,
          name,
          agentId: targetAgentId,
          cron: created.cron || null,
          nextRunAtMs: created.nextRunAtMs,
          isOneShot: created.isOneShot,
        },
      };
    }

    if (op === 'schedule.update') {
      const idKey = handler.idField ?? 'id';
      const scheduleId = String(args[idKey] ?? args.scheduleId ?? args.id ?? '').trim();
      if (!scheduleId) {
        return {
          output: { ok: false, code: 'INVALID_ID', error: 'schedule id is required' },
          isError: true,
          code: 'INVALID_ID',
        };
      }
      const nameKey = handler.nameField ?? 'title';
      const rawName = args[nameKey] ?? args.name ?? args.title;
      const nextName = rawName !== undefined ? String(rawName).trim() : undefined;
      if (rawName !== undefined && !nextName) {
        return {
          output: { ok: false, code: 'INVALID_NAME', error: 'schedule name/title cannot be empty' },
          isError: true,
          code: 'INVALID_NAME',
        };
      }
      const cronKey = handler.cronField ?? 'cron';
      if (args[cronKey] !== undefined && typeof args[cronKey] !== 'string') {
        return {
          output: { ok: false, code: 'INVALID_CRON', error: `${cronKey} must be a string` },
          isError: true,
          code: 'INVALID_CRON',
        };
      }
      const cron = args[cronKey] !== undefined ? args[cronKey].trim() : undefined;
      const runAtMs = parseScheduleRunAtMs(args, handler);
      const tzKey = handler.timeZoneField ?? 'timeZone';
      if (args[tzKey] !== undefined && typeof args[tzKey] !== 'string') {
        return {
          output: { ok: false, code: 'INVALID_TIMEZONE', error: `${tzKey} must be a string` },
          isError: true,
          code: 'INVALID_TIMEZONE',
        };
      }
      const timeZone = args[tzKey] !== undefined ? args[tzKey].trim() || null : undefined;
      const enabled = typeof args.enabled === 'boolean' ? args.enabled : undefined;

      const payloadPatch: Record<string, unknown> = {};
      if (handler.payloadFields && handler.payloadFields.length > 0) {
        for (const f of handler.payloadFields) {
          if (args[f] !== undefined) payloadPatch[f] = args[f];
        }
      } else {
        for (const [k, v] of Object.entries(args)) {
          if (v !== undefined && k !== idKey && k !== 'id' && k !== 'scheduleId') {
            payloadPatch[k] = v;
          }
        }
      }
      if (typeof args.message === 'string') {
        payloadPatch.message = args.message;
      }

      const updated = updatePluginSchedule(db, {
        pluginId: plugin.id,
        ownerUserId: userId,
        scheduleId,
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(cron !== undefined ? { cron } : {}),
        ...(runAtMs !== undefined ? { runAtMs } : {}),
        ...(timeZone !== undefined ? { timeZone } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        payload: payloadPatch,
      });
      if (!updated) {
        return {
          output: { ok: false, code: 'NOT_FOUND', error: `schedule not found: ${scheduleId}` },
          isError: true,
          code: 'NOT_FOUND',
        };
      }
      return {
        output: {
          ok: true,
          id: updated.id,
          scheduleId: updated.id,
          name: updated.name,
          agentId: updated.agentId,
          cron: updated.cron || null,
          nextRunAtMs: updated.nextRunAtMs,
          isOneShot: updated.isOneShot,
          enabled: updated.enabled,
        },
      };
    }

    if (op === 'schedule.cancel') {
      const idKey = handler.idField ?? 'id';
      const scheduleId = String(args[idKey] ?? args.scheduleId ?? args.id ?? '').trim();
      if (!scheduleId) {
        return {
          output: { ok: false, code: 'INVALID_ID', error: 'schedule id is required' },
          isError: true,
          code: 'INVALID_ID',
        };
      }
      const deleted = cancelPluginSchedule(db, {
        pluginId: plugin.id,
        ownerUserId: userId,
        scheduleId,
      });
      return {
        output: { ok: true, deleted, id: scheduleId },
      };
    }
  } catch (err) {
    return {
      output: { ok: false, code: 'SCHEDULE_ERROR', error: err instanceof Error ? err.message : String(err) },
      isError: true,
      code: 'SCHEDULE_ERROR',
    };
  }

  return {
    output: { ok: false, code: 'UNSUPPORTED_OP', error: `Unsupported schedule handler op: ${op}` },
    isError: true,
    code: 'UNSUPPORTED_OP',
  };
}
