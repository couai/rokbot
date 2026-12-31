import { ProactiveEngine } from '../kernel/proactive.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';

export const DEFAULT_PROACTIVE_DEFAULTS = {
  enabled: true,
  mode: 'full' as 'off' | 'task_only' | 'full',
  personaAdapt: true,
  proactiveCallEnabled: false,
  quietHours: { enabled: true, start: '22:30', end: '08:00' },
  maxDailyPerBot: 3,
  minIntervalMinutes: 60,
  checkInIntervalMinutes: 120,
  milestoneReportMinutes: 5,
  backoffAfterUnanswered: 2,
};

export function mapCanonicalProactiveMode(raw: unknown): 'inherit' | 'off' | 'task_only' | 'full' {
  if (raw === 'inherit' || raw === 'off' || raw === 'task_only' || raw === 'full') return raw;
  if (raw === 'silent') return 'off';
  if (raw === 'digest') return 'task_only';
  if (raw === 'active') return 'full';
  return 'inherit';
}

export function readProactiveBotRow(
  db: HostDatabase,
  agentId: string,
  opts?: {
    row?: Record<string, unknown> | null;
    agent?: AgentRecord | null;
    includeDegradation?: boolean;
    history?: Array<{ agentId?: string; decision?: string; atMs?: number }>;
    proactiveEngine?: ProactiveEngine;
    preloaded?: {
      hasOpenTasks?: boolean;
      lastUserInteractionAtMs?: number;
    };
  },
) {
  const row =
    opts && 'row' in opts
      ? opts.row ?? undefined
      : (db.db.prepare('SELECT * FROM proactive_configs WHERE agent_id = ?').get(agentId) as
          | Record<string, unknown>
          | undefined);
  if (!row) return null;
  const mode = mapCanonicalProactiveMode(row.mode);
  const qhMode =
    row.quiet_hours_mode === 'custom' || row.quiet_hours_mode === 'off' ? row.quiet_hours_mode : 'inherit';
  const cooldownMinutes = Number(row.cooldown_minutes ?? 60);
  let degradation: ReturnType<ProactiveEngine['getBotDegradationState']> | undefined;
  if (opts?.includeDegradation !== false) {
    const ag = opts && 'agent' in opts ? opts.agent ?? null : db.getAgentRecord(agentId);
    if (ag) {
      const hasOpenTasks =
        opts?.preloaded?.hasOpenTasks !== undefined
          ? opts.preloaded.hasOpenTasks
          : db.listAgentTasks(agentId).some((t) => t.status === 'in_progress' || t.status === 'for_review');
      const engine = opts?.proactiveEngine ?? new ProactiveEngine(db);
      degradation = engine.getBotDegradationState(
        agentId,
        ag.ownerUserId,
        cooldownMinutes,
        1,
        Date.now(),
        hasOpenTasks,
        {
          ...(opts?.history ? { history: opts.history } : {}),
          agentCreatedAtMs: ag.createdAtMs,
          configUpdatedAtMs: Number(row.updated_at_ms ?? 0),
          ...(opts?.preloaded?.lastUserInteractionAtMs !== undefined
            ? { lastUserInteractionAtMs: opts.preloaded.lastUserInteractionAtMs }
            : {}),
        },
      );
    }
  }
  return {
    agentId,
    enabled: Boolean(row.enabled),
    mode,
    styleOverride: typeof row.style_override === 'string' ? row.style_override : 'auto',
    proactiveCallMode:
      row.proactive_call_mode === 'on' || row.proactive_call_mode === 'off'
        ? (row.proactive_call_mode as 'on' | 'off')
        : ('inherit' as const),
    cooldownMinutes,
    ...(degradation ? { degradation } : {}),
    quietHours: {
      mode: qhMode as 'inherit' | 'custom' | 'off',
      enabled: qhMode !== 'off',
      start: typeof row.quiet_hours_start === 'string' ? row.quiet_hours_start : undefined,
      end: typeof row.quiet_hours_end === 'string' ? row.quiet_hours_end : undefined,
    },
    quietHoursStart: typeof row.quiet_hours_start === 'string' ? row.quiet_hours_start : undefined,
    quietHoursEnd: typeof row.quiet_hours_end === 'string' ? row.quiet_hours_end : undefined,
    timeZone: typeof row.time_zone === 'string' ? row.time_zone : undefined,
    customHint: typeof row.custom_hint === 'string' ? row.custom_hint : '',
    topics: (() => {
      try {
        return JSON.parse(String(row.topics_json ?? '[]')) as string[];
      } catch {
        return [];
      }
    })(),
    maxDailyMessages: Number(row.max_daily_messages ?? 5),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function upsertProactiveBotRow(
  db: HostDatabase,
  agentId: string,
  patch: Record<string, unknown>,
  opts?: { includeDegradation?: boolean },
) {
  const cur = readProactiveBotRow(db, agentId, { includeDegradation: false });
  const now = Date.now();
  const mode = patch.mode !== undefined ? mapCanonicalProactiveMode(patch.mode) : (cur?.mode ?? 'inherit');
  const enabled =
    typeof patch.enabled === 'boolean'
      ? patch.enabled
      : mode === 'off'
        ? false
        : mode === 'full' || mode === 'task_only'
          ? true
          : (cur?.enabled ?? false);
  const styleOverride =
    typeof patch.styleOverride === 'string' &&
    ['auto', 'executive', 'companion', 'coach', 'researcher', 'concise'].includes(patch.styleOverride)
      ? patch.styleOverride
      : (cur?.styleOverride ?? 'auto');
  const proactiveCallMode: 'inherit' | 'on' | 'off' =
    patch.proactiveCallMode === 'inherit' || patch.proactiveCallMode === 'on' || patch.proactiveCallMode === 'off'
      ? patch.proactiveCallMode
      : typeof patch.proactiveCallEnabled === 'boolean'
        ? (patch.proactiveCallEnabled ? 'on' : 'off')
        : (cur?.proactiveCallMode ?? 'inherit');
  const cooldownMinutes =
    typeof patch.cooldownMinutes === 'number' && Number.isFinite(patch.cooldownMinutes)
      ? Math.max(0, Math.round(patch.cooldownMinutes))
      : (cur?.cooldownMinutes ?? 60);
  const qhObj = patch.quietHours && typeof patch.quietHours === 'object' ? (patch.quietHours as Record<string, unknown>) : null;
  const quietHoursMode =
    qhObj && (qhObj.mode === 'inherit' || qhObj.mode === 'custom' || qhObj.mode === 'off')
      ? qhObj.mode
      : qhObj && qhObj.enabled === false
        ? 'off'
        : typeof patch.quietHoursStart === 'string' || typeof patch.quietHoursEnd === 'string'
          ? 'custom'
          : (cur?.quietHours.mode ?? 'inherit');
  const quietHoursStart =
    typeof qhObj?.start === 'string'
      ? qhObj.start
      : typeof patch.quietHoursStart === 'string'
        ? patch.quietHoursStart
        : (cur?.quietHoursStart ?? null);
  const quietHoursEnd =
    typeof qhObj?.end === 'string'
      ? qhObj.end
      : typeof patch.quietHoursEnd === 'string'
        ? patch.quietHoursEnd
        : (cur?.quietHoursEnd ?? null);
  const timeZone = typeof patch.timeZone === 'string' ? patch.timeZone : (cur?.timeZone ?? null);
  const customHint = typeof patch.customHint === 'string' ? patch.customHint : (cur?.customHint ?? null);
  const topics = Array.isArray(patch.topics) ? patch.topics.map(String) : (cur?.topics ?? []);
  const maxDailyMessages =
    typeof patch.maxDailyMessages === 'number' && Number.isFinite(patch.maxDailyMessages)
      ? Math.max(0, Math.round(patch.maxDailyMessages))
      : typeof patch.maxDailyPerBot === 'number' && Number.isFinite(patch.maxDailyPerBot)
        ? Math.max(0, Math.round(patch.maxDailyPerBot))
        : (cur?.maxDailyMessages ?? 5);

  db.db
    .prepare(
      `INSERT INTO proactive_configs (
         agent_id, enabled, mode, style_override, proactive_call_mode, cooldown_minutes, quiet_hours_mode, quiet_hours_start,
         quiet_hours_end, time_zone, custom_hint, topics_json, max_daily_messages, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         enabled = excluded.enabled,
         mode = excluded.mode,
         style_override = excluded.style_override,
         proactive_call_mode = excluded.proactive_call_mode,
         cooldown_minutes = excluded.cooldown_minutes,
         quiet_hours_mode = excluded.quiet_hours_mode,
         quiet_hours_start = excluded.quiet_hours_start,
         quiet_hours_end = excluded.quiet_hours_end,
         time_zone = excluded.time_zone,
         custom_hint = excluded.custom_hint,
         topics_json = excluded.topics_json,
         max_daily_messages = excluded.max_daily_messages,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      agentId,
      enabled ? 1 : 0,
      mode,
      styleOverride,
      proactiveCallMode,
      cooldownMinutes,
      quietHoursMode,
      quietHoursStart,
      quietHoursEnd,
      timeZone,
      customHint,
      JSON.stringify(topics),
      maxDailyMessages,
      now,
    );
  return readProactiveBotRow(
    db,
    agentId,
    opts?.includeDegradation !== undefined ? { includeDegradation: opts.includeDegradation } : undefined,
  )!;
}

export function readProactiveBotConfigsForOwner(
  db: HostDatabase,
  ownerUserId: string,
  opts?: {
    agents?: AgentRecord[];
    history?: Array<{ agentId?: string; decision?: string; atMs?: number }>;
  },
): Record<string, NonNullable<ReturnType<typeof readProactiveBotRow>>> {
  const agents = opts?.agents ?? db.listOwnedAgentRecords(ownerUserId);
  const cfgRows = db.db
    .prepare(
      `SELECT p.* FROM proactive_configs p
       INNER JOIN agents a ON a.id = p.agent_id
       WHERE a.owner_user_id = ?`,
    )
    .all(ownerUserId) as Record<string, unknown>[];
  const cfgByAgent = new Map<string, Record<string, unknown>>();
  for (const r of cfgRows) cfgByAgent.set(String(r.agent_id), r);

  const configuredAgentIds = agents.filter((ag) => cfgByAgent.has(ag.id)).map((ag) => ag.id);
  const openTasksAgentSet = new Set<string>();
  if (configuredAgentIds.length > 0) {
    const openRows = db.db
      .prepare(
        `SELECT t.agent_id, COUNT(*) AS cnt
         FROM agent_tasks t
         INNER JOIN agents a ON a.id = t.agent_id
         WHERE a.owner_user_id = ? AND t.status IN ('in_progress', 'for_review')
         GROUP BY t.agent_id`,
      )
      .all(ownerUserId) as Array<{ agent_id: string; cnt: number }>;
    for (const r of openRows) {
      if (Number(r.cnt ?? 0) > 0) openTasksAgentSet.add(String(r.agent_id));
    }
  }

  const history =
    opts?.history ??
    db.getJsonScope<Array<{ agentId?: string; decision?: string; atMs?: number }>>(
      `proactive_history:${ownerUserId}`,
      [],
    );
  const proactiveEngine = new ProactiveEngine(db);
  const lastUserInteractionByAgent = proactiveEngine.getLastUserInteractionAtMsBatch(configuredAgentIds);

  const botConfigs: Record<string, NonNullable<ReturnType<typeof readProactiveBotRow>>> = {};
  for (const ag of agents) {
    const row = cfgByAgent.get(ag.id);
    if (!row) continue;
    const cfg = readProactiveBotRow(db, ag.id, {
      row,
      agent: ag,
      history,
      proactiveEngine,
      preloaded: {
        hasOpenTasks: openTasksAgentSet.has(ag.id),
        lastUserInteractionAtMs: lastUserInteractionByAgent.get(ag.id) ?? 0,
      },
    });
    if (cfg) botConfigs[ag.id] = cfg;
  }
  return botConfigs;
}

