

import { parseSkillEvalJson } from '../../../kernel/skill-eval.js';
import { AUTOMATION_UNATTENDED_POLICIES, isValidCron, type AutomationUnattendedPolicy } from '../../../kernel/scheduler.js';
import { normalizeExtraAllowedTools } from '../../../kernel/tools/role-policy.js';

import { badRequest, conflict, forbidden, notFound, readJson, sendJson } from '../../../util/http.js';
import { uuid } from '../../../util/ids.js';

import { applySkillReviewDecision, mapSkillReviewRow } from '../../r24-routes.js';
import {
  DEFAULT_PROACTIVE_DEFAULTS,
  mapCanonicalProactiveMode,
  readProactiveBotConfigsForOwner,
  upsertProactiveBotRow,
} from '../../proactive-bot-helpers.js';
import type { AdminRouteContext } from './context.js';

function parseAdminUnattendedPolicy(raw: unknown, role: 'admin' | 'member'): AutomationUnattendedPolicy | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !AUTOMATION_UNATTENDED_POLICIES.includes(raw as AutomationUnattendedPolicy)) {
    throw badRequest('unattendedPolicy must be ask, allow-read-only, allow-all, or skip');
  }
  if (raw === 'allow-all' && role !== 'admin') {
    throw forbidden('admin permission required for unattendedPolicy=allow-all');
  }
  return raw as AutomationUnattendedPolicy;
}

function parseAdminExtraAllowedTools(raw: unknown, role: 'admin' | 'member'): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw badRequest('extraAllowedTools must be an array of tool names');
  const normalized = normalizeExtraAllowedTools(raw);
  if (normalized.length > 0 && role !== 'admin') {
    throw forbidden('admin permission required for extraAllowedTools');
  }
  return normalized;
}

export async function handleAdminOpsProactiveSkillsRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  if (sub === '/tasks/overview' && method === 'GET') {
    const bots = deps.db.getTasksOverview(auth.user.id, 'admin');
    const runningCount = bots.filter((b) => Boolean(b.isRunning)).length;
    const defaultsKey = `proactive_defaults:${auth.user.id}`;
    const defaults = {
      ...DEFAULT_PROACTIVE_DEFAULTS,
      ...deps.db.getJsonScope<Partial<typeof DEFAULT_PROACTIVE_DEFAULTS>>(defaultsKey, {}),
    };
    const allHistory = deps.db.getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, []);
    const history = allHistory.slice(0, 50);
    const botConfigs = readProactiveBotConfigsForOwner(deps.db, auth.user.id, {
      history: allHistory as Array<{ agentId?: string; decision?: string; atMs?: number }>,
    });
    sendJson(res, 200, {
      ok: true,
      bots,
      runningCount,
      proactive: {
        settings: { ...defaults, bots: botConfigs },
        history,
      },
    });
    return true;
  }

  if (sub === '/proactive/settings' && (method === 'GET' || method === 'PUT')) {
    const defaultsKey = `proactive_defaults:${auth.user.id}`;
    let defaults = {
      ...DEFAULT_PROACTIVE_DEFAULTS,
      ...deps.db.getJsonScope<Partial<typeof DEFAULT_PROACTIVE_DEFAULTS>>(defaultsKey, {}),
    };
    if (method === 'PUT') {
      const patch = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const incomingRaw =
        patch.settings && typeof patch.settings === 'object' ? (patch.settings as Record<string, unknown>) : patch;
      const flatPatch: Record<string, unknown> = {};
      for (const k of [
        'enabled',
        'mode',
        'personaAdapt',
        'proactiveCallEnabled',
        'quietHours',
        'maxDailyPerBot',
        'minIntervalMinutes',
        'checkInIntervalMinutes',
        'milestoneReportMinutes',
        'backoffAfterUnanswered',
      ]) {
        if (incomingRaw[k] !== undefined) flatPatch[k] = incomingRaw[k];
      }
      if (flatPatch.quietHours === undefined && (incomingRaw.quietHoursStart !== undefined || incomingRaw.quietHoursEnd !== undefined)) {
        flatPatch.quietHours = {
          enabled: true,
          start: typeof incomingRaw.quietHoursStart === 'string' ? incomingRaw.quietHoursStart : defaults.quietHours.start,
          end: typeof incomingRaw.quietHoursEnd === 'string' ? incomingRaw.quietHoursEnd : defaults.quietHours.end,
        };
      }
      if (flatPatch.minIntervalMinutes === undefined && typeof incomingRaw.cooldownMinutes === 'number') {
        flatPatch.minIntervalMinutes = incomingRaw.cooldownMinutes;
      }
      if (flatPatch.maxDailyPerBot === undefined && typeof incomingRaw.maxPerDay === 'number') {
        flatPatch.maxDailyPerBot = incomingRaw.maxPerDay;
      }
      const dPatch =
        incomingRaw.defaults && typeof incomingRaw.defaults === 'object'
          ? { ...flatPatch, ...(incomingRaw.defaults as Record<string, unknown>) }
          : Object.keys(flatPatch).length > 0
            ? flatPatch
            : null;
      if (dPatch) {
        defaults = {
          ...defaults,
          ...(typeof dPatch.enabled === 'boolean' ? { enabled: dPatch.enabled } : {}),
          ...(dPatch.mode !== undefined
            ? {
                mode:
                  mapCanonicalProactiveMode(dPatch.mode) === 'inherit'
                    ? defaults.mode
                    : (mapCanonicalProactiveMode(dPatch.mode) as 'off' | 'task_only' | 'full'),
              }
            : {}),
          ...(typeof dPatch.personaAdapt === 'boolean' ? { personaAdapt: dPatch.personaAdapt } : {}),
          ...(typeof dPatch.proactiveCallEnabled === 'boolean' ? { proactiveCallEnabled: dPatch.proactiveCallEnabled } : {}),
          ...(dPatch.quietHours && typeof dPatch.quietHours === 'object'
            ? {
                quietHours: {
                  ...defaults.quietHours,
                  ...(dPatch.quietHours as { enabled?: boolean; start?: string; end?: string }),
                },
              }
            : {}),
          ...(typeof dPatch.maxDailyPerBot === 'number' && Number.isFinite(dPatch.maxDailyPerBot)
            ? { maxDailyPerBot: Math.max(0, Math.round(dPatch.maxDailyPerBot)) }
            : {}),
          ...(typeof dPatch.minIntervalMinutes === 'number' && Number.isFinite(dPatch.minIntervalMinutes)
            ? { minIntervalMinutes: Math.max(1, Math.round(dPatch.minIntervalMinutes)) }
            : {}),
          ...(typeof dPatch.checkInIntervalMinutes === 'number' && Number.isFinite(dPatch.checkInIntervalMinutes)
            ? { checkInIntervalMinutes: Math.max(1, Math.round(dPatch.checkInIntervalMinutes)) }
            : {}),
          ...(typeof dPatch.milestoneReportMinutes === 'number' && Number.isFinite(dPatch.milestoneReportMinutes)
            ? { milestoneReportMinutes: Math.max(1, Math.round(dPatch.milestoneReportMinutes)) }
            : {}),
          ...(typeof dPatch.backoffAfterUnanswered === 'number' && Number.isFinite(dPatch.backoffAfterUnanswered)
            ? { backoffAfterUnanswered: Math.max(1, Math.round(dPatch.backoffAfterUnanswered)) }
            : {}),
        };
      }
      const hasBotsPatch = Boolean(incomingRaw.bots && typeof incomingRaw.bots === 'object');
      if (dPatch || hasBotsPatch) {
        deps.db.db.transaction(() => {
          if (dPatch) {
            deps.db.setJsonScope(defaultsKey, defaults);
          }
          if (hasBotsPatch) {
            for (const [botId, botCfg] of Object.entries(incomingRaw.bots as Record<string, unknown>)) {
              if (!botCfg || typeof botCfg !== 'object') continue;
              const ag = deps.db.getAgentRecord(botId);
              if (!ag || ag.ownerUserId !== auth.user.id) continue;
              upsertProactiveBotRow(deps.db, botId, botCfg as Record<string, unknown>, { includeDegradation: false });
            }
          }
        })();
      }
    }
    const botsMap = readProactiveBotConfigsForOwner(deps.db, auth.user.id);
    sendJson(res, 200, { ok: true, defaults, settings: defaults, bots: botsMap });
    return true;
  }

  if (sub === '/proactive/history' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? '';
    const limitRaw = Number(url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    const all = deps.db.getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, []);
    const entries = (agentId ? all.filter((e) => e.agentId === agentId) : all).slice(0, limit);
    sendJson(res, 200, { ok: true, entries, history: entries });
    return true;
  }

  const loadPendingReviewCounts = (): Map<string, number> => {
    const counts = new Map<string, number>();
    try {
      const agg = deps.db.db
        .prepare(
          "SELECT skill_id, COUNT(*) AS c FROM skill_reviews WHERE status = 'pending' AND skill_id IS NOT NULL GROUP BY skill_id",
        )
        .all() as Array<{ skill_id: string; c: number }>;
      for (const row of agg) {
        counts.set(String(row.skill_id), Number(row.c ?? 0));
      }
    } catch {
      // tolerate older schemas
    }
    return counts;
  };

  const mapAdminSkillRow = (r: Record<string, unknown>, pendingCounts?: Map<string, number>) => {
    const id = String(r.id);
    let pendingReviewCount = 0;
    if (pendingCounts) {
      pendingReviewCount = pendingCounts.get(id) ?? 0;
    } else {
      try {
        const pend = deps.db.db
          .prepare("SELECT COUNT(*) AS c FROM skill_reviews WHERE skill_id = ? AND status = 'pending'")
          .get(id) as { c: number } | undefined;
        pendingReviewCount = Number(pend?.c ?? 0);
      } catch {
        pendingReviewCount = 0;
      }
    }
    return {
      id,
      agentId: r.agent_id ? String(r.agent_id) : null,
      name: String(r.name),
      description: String(r.description ?? ''),
      content: String(r.content ?? ''),
      published: Boolean(r.published),
      status: r.status === 'draft' ? 'draft' : 'active',
      eval: parseSkillEvalJson(r.eval_json),
      version: Number(r.version ?? 1),
      authorType: String(r.author_type ?? 'user'),
      turnId: r.turn_id ? String(r.turn_id) : null,
      pendingReviewCount,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  };

  if (sub === '/skills' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId')?.trim() || '';
      const limitRaw = Number(url.searchParams.get('limit') ?? '200');
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 200;
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        const rows = deps.db.db
          .prepare('SELECT * FROM skills WHERE agent_id = ? OR agent_id IS NULL ORDER BY updated_at_ms DESC LIMIT ?')
          .all(agentId, limit) as Record<string, unknown>[];
        const pendingCounts = rows.length > 0 ? loadPendingReviewCounts() : new Map<string, number>();
        sendJson(res, 200, { ok: true, skills: rows.map((r) => mapAdminSkillRow(r, pendingCounts)) });
        return true;
      }
      const rows = deps.db.db
        .prepare(
          `SELECT s.* FROM skills s
           LEFT JOIN agents a ON a.id = s.agent_id
           WHERE s.agent_id IS NULL OR a.owner_user_id = ?
           ORDER BY s.updated_at_ms DESC
           LIMIT ?`,
        )
        .all(auth.user.id, limit) as Record<string, unknown>[];
      const pendingCounts = rows.length > 0 ? loadPendingReviewCounts() : new Map<string, number>();
      sendJson(res, 200, { ok: true, skills: rows.map((r) => mapAdminSkillRow(r, pendingCounts)) });
      return true;
    }
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const id = uuid();
    const now = Date.now();
    const name = String(body.name ?? 'Skill').trim() || 'Skill';
    const description = String(body.description ?? '');
    const content = String(body.content ?? body.instructions ?? '');
    const published = body.published !== undefined ? (body.published ? 1 : 0) : (body.enabled !== undefined ? (body.enabled ? 1 : 0) : 0);
    const authorType = typeof body.authorType === 'string' ? body.authorType : 'admin';
    const turnId = typeof body.turnId === 'string' ? body.turnId : null;
    const created = deps.db.db.transaction(() => {
      deps.db.db
        .prepare(
          'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, turn_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)',
        )
        .run(id, agentId, name, description, content, auth.user.id, published, authorType, turnId, now, now);
      deps.db.db
        .prepare(
          'INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
        )
        .run(uuid(), id, content, 'Initial revision', auth.user.id, published, now);
      return deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Record<string, unknown>;
    })();
    sendJson(res, 201, { ok: true, skill: mapAdminSkillRow(created) });
    return true;
  }

  if (sub === '/skills/reviews' && method === 'GET') {
    const agentId = url.searchParams.get('agentId');
    const status = url.searchParams.get('status');
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (agentId) {
      clauses.push('sr.agent_id = ?');
      params.push(agentId);
    }
    if (status) {
      clauses.push('sr.status = ?');
      params.push(status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = deps.db.db
      .prepare(
        `SELECT sr.*, CASE WHEN sr.skill_id IS NOT NULL AND s.agent_id IS NULL THEN 1 ELSE 0 END AS is_global_skill, g.name AS agent_name
         FROM skill_reviews sr
         LEFT JOIN agents g ON g.id = sr.agent_id
         LEFT JOIN skills s ON s.id = sr.skill_id
         ${where}
         ORDER BY sr.created_at_ms DESC LIMIT 200`,
      )
      .all(...params) as Record<string, unknown>[];
    sendJson(res, 200, { ok: true, reviews: rows.map(mapSkillReviewRow) });
    return true;
  }

  const adminSkillReviewActionMatch = /^\/skills\/reviews\/([^/]+)\/(approve|reject)$/.exec(sub);
  if (adminSkillReviewActionMatch && method === 'POST') {
    const reviewId = decodeURIComponent(adminSkillReviewActionMatch[1]!);
    const action = adminSkillReviewActionMatch[2] === 'approve' ? 'approved' : 'rejected';
    const review = applySkillReviewDecision(deps, reviewId, action, auth.user.id, auth.user.role);
    sendJson(res, 200, { ok: true, review });
    return true;
  }

  const skillItemMatch = /^\/skills\/([^/]+)$/.exec(sub);
  if (skillItemMatch) {
    const skillId = decodeURIComponent(skillItemMatch[1]!);
    const row = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`skill not found: ${skillId}`);
    if (row.agent_id != null) deps.auth.assertAgentAccess(auth, String(row.agent_id));
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, skill: mapAdminSkillRow(row) });
      return true;
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      if (typeof body.agentId === 'string' && body.agentId.trim()) {
        deps.auth.assertAgentAccess(auth, body.agentId.trim());
      }
      const updated = deps.db.db.transaction(() => {
        const freshRow = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as
          | Record<string, unknown>
          | undefined;
        if (!freshRow) throw notFound(`skill not found: ${skillId}`);
        if (freshRow.agent_id != null) deps.auth.assertAgentAccess(auth, String(freshRow.agent_id));
        const maxVer = (
          deps.db.db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM skill_revisions WHERE skill_id = ?').get(skillId) as {
            m: number;
          }
        ).m;
        const currentVer = Number(freshRow.version ?? maxVer ?? 1);
        if (typeof body.expectedVersion === 'number' && body.expectedVersion !== currentVer) {
          throw conflict(`skill version mismatch: expected ${body.expectedVersion}, actual ${currentVer}`);
        }
        const now = Date.now();
        const nextVer = Math.max(maxVer, currentVer) + 1;
        const nextAgentId =
          body.agentId === null
            ? null
            : typeof body.agentId === 'string' && body.agentId.trim()
              ? body.agentId.trim()
              : freshRow.agent_id
                ? String(freshRow.agent_id)
                : null;
        const nextName = typeof body.name === 'string' ? body.name.trim() || String(freshRow.name) : String(freshRow.name);
        const nextDesc = typeof body.description === 'string' ? body.description : String(freshRow.description ?? '');
        const nextContent =
          typeof body.content === 'string'
            ? body.content
            : typeof body.instructions === 'string'
              ? body.instructions
              : String(freshRow.content ?? '');
        const nextPublished =
          body.published !== undefined
            ? (body.published ? 1 : 0)
            : body.enabled !== undefined
              ? (body.enabled ? 1 : 0)
              : Number(freshRow.published ?? 0);
        deps.db.db
          .prepare(
            'UPDATE skills SET agent_id = ?, name = ?, description = ?, content = ?, published = ?, version = ?, updated_at_ms = ? WHERE id = ?',
          )
          .run(nextAgentId, nextName, nextDesc, nextContent, nextPublished, nextVer, now, skillId);
        deps.db.db
          .prepare(
            'INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            uuid(),
            skillId,
            nextVer,
            nextContent,
            typeof body.summary === 'string' ? body.summary : `Updated v${nextVer}`,
            auth.user.id,
            nextPublished,
            now,
          );
        return deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown>;
      })();
      sendJson(res, 200, { ok: true, skill: mapAdminSkillRow(updated) });
      return true;
    }
    if (method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM skills WHERE id = ?').run(skillId);
      sendJson(res, 200, { ok: true, id: skillId });
      return true;
    }
  }

  if (sub === '/automations' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      const includePlugin = url.searchParams.get('includePlugin') === '1' || url.searchParams.get('includePlugin') === 'true';
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        sendJson(res, 200, { ok: true, automations: deps.scheduler.listForAgent(agentId, { includePlugin }) });
        return true;
      }
      sendJson(res, 200, { ok: true, automations: deps.scheduler.listAll(auth.user.id, { includePlugin }) });
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? 'main').trim() || 'main';
    deps.auth.assertAgentAccess(auth, agentId);
    const name = String(body.name ?? '').trim() || 'Routine';
    const rawSchedule =
      body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
        ? (body.schedule as Record<string, unknown>)
        : undefined;
    const rawTrigger =
      typeof body.triggerType === 'string'
        ? body.triggerType
        : typeof rawSchedule?.kind === 'string'
          ? rawSchedule.kind
          : undefined;
    if (
      rawTrigger !== undefined &&
      rawTrigger !== 'cron' &&
      rawTrigger !== 'webhook' &&
      rawTrigger !== 'event' &&
      rawTrigger !== 'manual'
    ) {
      throw badRequest('triggerType must be cron, webhook, event, or manual');
    }
    const triggerType = (rawTrigger ?? 'cron') as 'cron' | 'webhook' | 'event' | 'manual';
    const timeZone =
      typeof body.timeZone === 'string'
        ? body.timeZone
        : typeof rawSchedule?.timeZone === 'string'
          ? rawSchedule.timeZone
          : undefined;
    const cron =
      triggerType !== 'cron'
        ? ''
        : String(
            body.cron ??
              rawSchedule?.cron ??
              (typeof body.schedule === 'string' ? body.schedule : ''),
          ).trim();
    const prompt = String(body.prompt ?? '').trim();
    if (triggerType === 'cron' && (!cron || !isValidCron(cron))) throw badRequest('invalid cron expression');
    if (!prompt) throw badRequest('prompt is required');
    const unattendedPolicy = parseAdminUnattendedPolicy(body.unattendedPolicy, auth.user.role);
    const extraAllowedTools = parseAdminExtraAllowedTools(body.extraAllowedTools, auth.user.role);
    const created = deps.scheduler.createAutomation(agentId, {
      name,
      triggerType,
      cron,
      timeZone,
      scheduleMeta: body.scheduleMeta && typeof body.scheduleMeta === 'object' ? (body.scheduleMeta as Record<string, unknown>) : undefined,
      triggerPresentation: typeof body.triggerPresentation === 'string' ? body.triggerPresentation : undefined,
      triggerDescription: typeof body.triggerDescription === 'string' ? body.triggerDescription : undefined,
      eventTrigger: body.eventTrigger && typeof body.eventTrigger === 'object' ? (body.eventTrigger as Record<string, unknown>) : undefined,
      deliveryTarget: typeof body.deliveryTarget === 'string' ? body.deliveryTarget : undefined,
      unattendedPolicy,
      extraAllowedTools,
      prompt,
      enabled: body.enabled !== false,
    });
    sendJson(res, 201, { ok: true, automation: created });
    return true;
  }

  const autoItemMatch = /^\/automations\/([^/]+)(\/run|\/runs)?$/.exec(sub);
  if (autoItemMatch) {
    const autoId = decodeURIComponent(autoItemMatch[1]!);
    const autoSub = autoItemMatch[2] ?? '';
    const autoRow = deps.db.db.prepare('SELECT agent_id FROM automations WHERE id = ?').get(autoId) as
      | { agent_id: string }
      | undefined;
    if (!autoRow) throw notFound(`automation not found: ${autoId}`);
    deps.auth.assertAgentAccess(auth, autoRow.agent_id);
    if (autoSub === '/runs' && method === 'GET') {
      sendJson(
        res,
        200,
        deps.scheduler.listRuns(autoId, {
          cursor: url.searchParams.get('cursor') ?? undefined,
          limit: Number(url.searchParams.get('limit') ?? 30) || 30,
        }),
      );
      return true;
    }
    if (autoSub === '/run' && method === 'POST') {
      await deps.scheduler.triggerNow(autoRow.agent_id, autoId, undefined, 'manual');
      sendJson(res, 200, { ok: true, id: autoId, triggered: true });
      return true;
    }
    if (!autoSub && method === 'GET') {
      sendJson(res, 200, { ok: true, automation: deps.scheduler.getAutomation(autoRow.agent_id, autoId) });
      return true;
    }
    if (!autoSub && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const rawSchedule =
        body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
          ? (body.schedule as Record<string, unknown>)
          : undefined;
      const rawTrigger =
        typeof body.triggerType === 'string'
          ? body.triggerType
          : typeof rawSchedule?.kind === 'string'
            ? rawSchedule.kind
            : undefined;
      if (
        rawTrigger !== undefined &&
        rawTrigger !== 'cron' &&
        rawTrigger !== 'webhook' &&
        rawTrigger !== 'event' &&
        rawTrigger !== 'manual'
      ) {
        throw badRequest('triggerType must be cron, webhook, event, or manual');
      }
      const triggerType = rawTrigger as 'cron' | 'webhook' | 'event' | 'manual' | undefined;
      const timeZone =
        typeof body.timeZone === 'string'
          ? body.timeZone
          : typeof rawSchedule?.timeZone === 'string'
            ? rawSchedule.timeZone
            : undefined;
      const cron =
        typeof body.cron === 'string'
          ? body.cron
          : typeof rawSchedule?.cron === 'string'
            ? rawSchedule.cron
            : undefined;
      if ((triggerType === undefined || triggerType === 'cron') && typeof cron === 'string' && cron.trim().length > 0 && !isValidCron(cron)) {
        throw badRequest('invalid cron expression');
      }
      const unattendedPolicy = parseAdminUnattendedPolicy(body.unattendedPolicy, auth.user.role);
      const extraAllowedTools = parseAdminExtraAllowedTools(body.extraAllowedTools, auth.user.role);
      const updated = deps.scheduler.updateAutomation(autoRow.agent_id, autoId, {
        name: typeof body.name === 'string' ? body.name : undefined,
        triggerType,
        cron,
        timeZone,
        scheduleMeta: body.scheduleMeta && typeof body.scheduleMeta === 'object' ? (body.scheduleMeta as Record<string, unknown>) : undefined,
        triggerPresentation: typeof body.triggerPresentation === 'string' ? body.triggerPresentation : undefined,
        triggerDescription: typeof body.triggerDescription === 'string' ? body.triggerDescription : undefined,
        eventTrigger: body.eventTrigger && typeof body.eventTrigger === 'object' ? (body.eventTrigger as Record<string, unknown>) : undefined,
        deliveryTarget: typeof body.deliveryTarget === 'string' ? body.deliveryTarget : undefined,
        unattendedPolicy,
        extraAllowedTools,
        prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      });
      sendJson(res, 200, { ok: true, automation: updated });
      return true;
    }
    if (!autoSub && method === 'DELETE') {
      deps.scheduler.deleteAutomation(autoRow.agent_id, autoId);
      sendJson(res, 200, { ok: true, id: autoId });
      return true;
    }
  }

  if (sub === '/notifications/test' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const now = Date.now();
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
    const notif = {
      id: uuid(),
      type: 'test',
      agentId,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'RokBot Test Notification',
      body:
        typeof body.body === 'string' && body.body.trim()
          ? body.body.trim()
          : 'This is a test notification sent from the Host Admin Console.',
      createdAt: new Date(now).toISOString(),
      deepLink: `/agents/${encodeURIComponent(agentId)}`,
    };
    const deliveredClients = deps.bus.hasForegroundClient(auth.user.id) ? 1 : 0;
    deps.bus.publishNotification(auth.user.id, notif);
    deps.bus.publish('notifications', { notification: notif, test: true }, { ownerUserId: auth.user.id, agentId });
    sendJson(res, 200, { ok: true, deliveredClients, notification: notif });
    return true;
  }

  return false;
}
