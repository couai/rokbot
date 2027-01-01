import { ConnectorsManager, isHostOnlyConnectorMeta } from '../../../connectors/manager.js';
import { assertCallerCanSetBotToolPermissions } from '../../../connectors/manager/permissions.js';
import { handleConnectorRoutes } from '../../../connectors/routes.js';
import { getPluginEngine, redactPluginConfig } from '../../../plugins/engine.js';
import { parseSkillEvalJson } from '../../../kernel/skill-eval.js';
import { AUTOMATION_UNATTENDED_POLICIES, isValidCron, type AutomationUnattendedPolicy } from '../../../kernel/scheduler.js';
import {
  findDisallowedExtraAllowedToolsForRole,
  normalizeExtraAllowedTools,
} from '../../../kernel/tools/role-policy.js';
import { badRequest, conflict, forbidden, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { uuid } from '../../../util/ids.js';
import { handleFederationLocalRoutes } from '../../federation.js';
import { handleLocalExecRoutes } from '../../local-exec.js';
import { handleShareRoutes } from '../../sharing.js';
import { buildUserProfilePayload, mapCanvasRow, skillEvalLimiter, type LocalRouteContext } from './helpers.js';

const inFlightSkillEvals = new Set<string>();

function parseHttpUnattendedPolicy(raw: unknown): AutomationUnattendedPolicy | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !AUTOMATION_UNATTENDED_POLICIES.includes(raw as AutomationUnattendedPolicy)) {
    throw badRequest('unattendedPolicy must be ask, allow-read-only, allow-all, or skip');
  }
  return raw as AutomationUnattendedPolicy;
}

function parseHttpExtraAllowedTools(raw: unknown, role: 'admin' | 'member'): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw badRequest('extraAllowedTools must be an array of tool names');
  const normalized = normalizeExtraAllowedTools(raw);
  const disallowed = findDisallowedExtraAllowedToolsForRole(normalized, role);
  if (disallowed.length > 0) {
    throw forbidden(`admin permission required for extraAllowedTools: ${disallowed.join(', ')}`);
  }
  return normalized;
}

export async function handleLocalSkillsAutomationsConnectorsRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps, origin } = ctx;

  /* ---------------------- Skills & Revisions ---------------------- */
  const mapSkillRow = (r: Record<string, unknown>, pendingReviewCount?: number) => {
    const id = String(r.id);
    const resolvedPendingCount =
      pendingReviewCount !== undefined
        ? pendingReviewCount
        : Number(
            (
              deps.db.db
                .prepare("SELECT COUNT(*) AS c FROM skill_reviews WHERE skill_id = ? AND status = 'pending'")
                .get(id) as { c: number } | undefined
            )?.c ?? 0,
          );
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
      pendingReviewCount: resolvedPendingCount,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  };

  if (pathname === '/local/skills' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      if (agentId) deps.auth.assertAgentAccess(auth, agentId);
      const rows = agentId
        ? (deps.db.db.prepare('SELECT * FROM skills WHERE agent_id = ? OR (agent_id IS NULL AND published = 1) ORDER BY updated_at_ms DESC').all(agentId) as Record<string, unknown>[])
        : auth.user.role === 'admin'
          ? (deps.db.db.prepare('SELECT * FROM skills ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[])
          : (deps.db.db
              .prepare(
                `SELECT s.* FROM skills s
                 LEFT JOIN agents a ON a.id = s.agent_id
                 WHERE (s.agent_id IS NULL AND s.published = 1) OR a.owner_user_id = ?
                 ORDER BY s.updated_at_ms DESC`,
              )
              .all(auth.user.id) as Record<string, unknown>[]);
      const pendingBySkill = new Map<string, number>();
      if (rows.length > 0) {
        const countRows = deps.db.db
          .prepare(
            "SELECT skill_id, COUNT(*) AS c FROM skill_reviews WHERE status = 'pending' AND skill_id IS NOT NULL GROUP BY skill_id",
          )
          .all() as Array<{ skill_id: string; c: number }>;
        for (const cr of countRows) {
          pendingBySkill.set(String(cr.skill_id), Number(cr.c ?? 0));
        }
      }
      sendJson(res, 200, {
        ok: true,
        skills: rows.map((r) => mapSkillRow(r, pendingBySkill.get(String(r.id)) ?? 0)),
      });
      return true;
    }
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId ? body.agentId : null;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    } else if (auth.user.role !== 'admin') {
      throw forbidden('admin role required for global skills');
    }
    const id = uuid();
    const now = Date.now();
    const name = String(body.name ?? 'Skill').trim() || 'Skill';
    const description = String(body.description ?? '');
    const content = String(body.content ?? '');
    const authorType = typeof body.authorType === 'string' ? body.authorType : 'user';
    const turnId = typeof body.turnId === 'string' ? body.turnId : null;
    const status = body.status === 'draft' ? 'draft' : 'active';
    deps.db.db.transaction(() => {
      deps.db.db
        .prepare(
          'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, status, version, author_type, turn_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?, ?)',
        )
        .run(id, agentId, name, description, content, auth.user.id, status, authorType, turnId, now, now);
      deps.db.db
        .prepare(
          'INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, 1, ?, ?, ?, 0, ?)',
        )
        .run(uuid(), id, content, 'Initial revision', auth.user.id, now);
    })();
    sendJson(res, 201, {
      ok: true,
      skill: {
        id,
        agentId,
        name,
        description,
        content,
        published: false,
        status,
        eval: null,
        version: 1,
        authorType,
        turnId,
        pendingReviewCount: 0,
        createdAtMs: now,
        updatedAtMs: now,
      },
    });
    return true;
  }

  const skillMatch = /^\/local\/skills\/([^/]+)(\/revisions|\/restore|\/publish|\/eval)?$/.exec(pathname);
  if (skillMatch) {
    const skillId = decodeURIComponent(skillMatch[1]!);
    const sub = skillMatch[2] ?? '';
    const row = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`skill not found: ${skillId}`);
    if (row.agent_id) {
      deps.auth.assertAgentAccess(auth, String(row.agent_id));
    } else if (method !== 'GET' && auth.user.role !== 'admin') {
      throw forbidden('admin role required to modify global skill');
    } else if (method === 'GET' && !row.published && auth.user.role !== 'admin') {
      throw forbidden('access denied to unpublished global skill');
    }

    if (sub === '/revisions' && method === 'GET') {
      const revs = deps.db.db
        .prepare('SELECT * FROM skill_revisions WHERE skill_id = ? ORDER BY version DESC')
        .all(skillId) as Record<string, unknown>[];
      sendJson(res, 200, {
        ok: true,
        revisions: revs.map((r) => ({
          id: String(r.id),
          skillId: String(r.skill_id),
          version: Number(r.version),
          content: String(r.content),
          summary: String(r.summary),
          authorId: r.author_id ? String(r.author_id) : undefined,
          published: Boolean(r.published),
          createdAtMs: Number(r.created_at_ms),
        })),
      });
      return true;
    }

    if (sub === '/restore' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const rev = typeof body.revisionId === 'string'
        ? (deps.db.db.prepare('SELECT * FROM skill_revisions WHERE id = ? AND skill_id = ?').get(body.revisionId, skillId) as Record<string, unknown> | undefined)
        : typeof body.version === 'number'
          ? (deps.db.db.prepare('SELECT * FROM skill_revisions WHERE version = ? AND skill_id = ?').get(body.version, skillId) as Record<string, unknown> | undefined)
          : undefined;
      if (!rev) throw notFound('skill revision not found');
      const now = Date.now();
      const nextContent = String(rev.content);
      const nextVer = deps.db.db.transaction(() => {
        const maxVer = (deps.db.db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM skill_revisions WHERE skill_id = ?').get(skillId) as { m: number }).m;
        const ver = maxVer + 1;
        deps.db.db.prepare('UPDATE skills SET content = ?, version = ?, updated_at_ms = ? WHERE id = ?').run(nextContent, ver, now, skillId);
        deps.db.db
          .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(uuid(), skillId, ver, nextContent, `Restored from v${rev.version}`, auth.user.id, Number(row.published), now);
        return ver;
      })();
      sendJson(res, 200, { ok: true, id: skillId, version: nextVer, content: nextContent });
      return true;
    }

    if (!sub && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        skill: mapSkillRow(row),
      });
      return true;
    }
    if (sub === '/publish' && method === 'POST') {
      const now = Date.now();
      deps.db.db
        .prepare("UPDATE skills SET status = 'active', updated_at_ms = ? WHERE id = ?")
        .run(now, skillId);
      const updated = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown>;
      const agentId = updated.agent_id ? String(updated.agent_id) : '';
      if (agentId) {
        const ownerUserId = deps.db.getAgentRecord(agentId)?.ownerUserId ?? auth.user.id;
        deps.bus.publish(
          'skills-review',
          { skillId, agentId, published: true },
          { ownerUserId, agentId },
        );
      } else {
        const scope = updated.published ? { public: true } : { adminOnly: true };
        deps.bus.publish(
          'skills-review',
          { skillId, agentId: null, published: true },
          scope,
        );
      }
      sendJson(res, 200, { ok: true, skill: mapSkillRow(updated) });
      return true;
    }
    if (sub === '/eval' && method === 'POST') {
      if (!deps.kernel?.evaluateDraftSkill) {
        throw badRequest('skill evaluator unavailable');
      }
      skillEvalLimiter.consumeOrThrow(
        `skill-eval:${auth.user.id}`,
        10,
        60_000,
        'skill eval rate limit exceeded',
      );
      if (inFlightSkillEvals.has(skillId)) {
        throw conflict(`skill evaluation already in progress for ${skillId}`);
      }
      let targetAgentId: string;
      if (row.agent_id) {
        targetAgentId = String(row.agent_id);
      } else {
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        const explicitAgentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
        if (explicitAgentId) {
          deps.auth.assertAgentAccess(auth, explicitAgentId);
          targetAgentId = explicitAgentId;
        } else {
          const accessible = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
          const mainAgentId = deps.db.getMainAgentId?.(auth.user.id);
          const fallback =
            (mainAgentId ? accessible.find((a) => a.id === mainAgentId) : undefined) ??
            accessible.find((a) => !a.isGroup) ??
            accessible[0];
          if (!fallback) {
            throw badRequest('no accessible agent available to evaluate global skill; specify agentId');
          }
          targetAgentId = fallback.id;
        }
      }
      if (inFlightSkillEvals.has(skillId)) {
        throw conflict(`skill evaluation already in progress for ${skillId}`);
      }
      inFlightSkillEvals.add(skillId);
      const ac = new AbortController();
      const onAborted = () => ac.abort(new Error('skill eval request aborted'));
      const onResClose = () => {
        if (!res.writableEnded) ac.abort(new Error('skill eval connection closed'));
      };
      req.once('aborted', onAborted);
      res.once('close', onResClose);
      try {
        const evalResult = await deps.kernel.evaluateDraftSkill(skillId, targetAgentId, auth.user.id, {
          signal: ac.signal,
        });
        if (ac.signal.aborted || res.writableEnded || res.destroyed) return true;
        const updated = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown>;
        sendJson(res, 200, { ok: true, eval: evalResult, skill: mapSkillRow(updated) });
        return true;
      } finally {
        inFlightSkillEvals.delete(skillId);
        req.removeListener('aborted', onAborted);
        res.removeListener('close', onResClose);
      }
    }
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const updatedSkill = deps.db.db.transaction(() => {
        const latestRow = deps.db.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as Record<string, unknown> | undefined;
        if (!latestRow) throw notFound(`skill not found: ${skillId}`);
        const maxVer = (deps.db.db.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM skill_revisions WHERE skill_id = ?').get(skillId) as { m: number }).m;
        const currentVer = Number(latestRow.version ?? maxVer ?? 1);
        if (typeof body.expectedVersion === 'number' && body.expectedVersion !== currentVer) {
          throw conflict(`skill version mismatch: expected ${body.expectedVersion}, actual ${currentVer}`);
        }
        const now = Date.now();
        const nextVer = Math.max(maxVer, currentVer) + 1;
        const nextName = typeof body.name === 'string' ? body.name : String(latestRow.name);
        const nextDesc = typeof body.description === 'string' ? body.description : String(latestRow.description);
        const nextContent = typeof body.content === 'string' ? body.content : String(latestRow.content);
        const nextAuthorType = typeof body.authorType === 'string' ? body.authorType : String(latestRow.author_type ?? 'user');
        const nextTurnId = typeof body.turnId === 'string' ? body.turnId : latestRow.turn_id ? String(latestRow.turn_id) : null;
        deps.db.db
          .prepare('UPDATE skills SET name = ?, description = ?, content = ?, version = ?, author_type = ?, turn_id = ?, updated_at_ms = ? WHERE id = ?')
          .run(nextName, nextDesc, nextContent, nextVer, nextAuthorType, nextTurnId, now, skillId);
        deps.db.db
          .prepare('INSERT INTO skill_revisions (id, skill_id, version, content, summary, author_id, published, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(uuid(), skillId, nextVer, nextContent, typeof body.summary === 'string' ? body.summary : `Updated v${nextVer}`, auth.user.id, Number(latestRow.published), now);
        return {
          ok: true,
          id: skillId,
          version: nextVer,
          name: nextName,
          description: nextDesc,
          content: nextContent,
          authorType: nextAuthorType,
          turnId: nextTurnId,
          updatedAtMs: now,
        };
      })();
      sendJson(res, 200, updatedSkill);
      return true;
    }
    if (!sub && method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM skills WHERE id = ?').run(skillId);
      sendJson(res, 200, { ok: true, id: skillId });
      return true;
    }
  }

  /* ---------------------- Automations CRUD + Run ---------------------- */
  if (pathname === '/local/automations' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      const agentId = url.searchParams.get('agentId');
      const includePlugin = url.searchParams.get('includePlugin') === '1' || url.searchParams.get('includePlugin') === 'true';
      if (agentId) {
        deps.auth.assertAgentAccess(auth, agentId);
        sendJson(res, 200, { ok: true, automations: deps.scheduler.listForAgent(agentId, { includePlugin }) });
      } else {
        sendJson(res, 200, { ok: true, automations: deps.scheduler.listAll(auth.user.id, { includePlugin }) });
      }
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const name = String(body.name ?? '').trim() || 'Routine';
    const rawSchedule = body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
      ? (body.schedule as Record<string, unknown>)
      : undefined;
    const rawTrigger = typeof body.triggerType === 'string'
      ? body.triggerType
      : typeof rawSchedule?.kind === 'string'
        ? rawSchedule.kind
        : undefined;
    if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
      throw badRequest('triggerType must be cron, webhook, event, or manual');
    }
    const triggerType = (rawTrigger ?? 'cron') as 'cron' | 'webhook' | 'event' | 'manual';
    const timeZone = typeof body.timeZone === 'string' ? body.timeZone : typeof rawSchedule?.timeZone === 'string' ? rawSchedule.timeZone : undefined;
    const cron =
      triggerType !== 'cron'
        ? ''
        : String(body.cron ?? rawSchedule?.cron ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    if (triggerType === 'cron' && (!cron || !isValidCron(cron))) throw badRequest('invalid cron expression');
    if (!prompt) throw badRequest('prompt is required');
    const unattendedPolicy = parseHttpUnattendedPolicy(body.unattendedPolicy);
    const extraAllowedTools = parseHttpExtraAllowedTools(body.extraAllowedTools, auth.user.role);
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

  const autoMatch = /^\/local\/automations\/([^/]+)(\/run|\/rerun|\/runs|\/webhook)?$/.exec(pathname);
  if (autoMatch) {
    const autoId = decodeURIComponent(autoMatch[1]!);
    const sub = autoMatch[2] ?? '';
    const row = deps.db.db.prepare('SELECT agent_id FROM automations WHERE id = ?').get(autoId) as { agent_id: string } | undefined;
    if (!row) throw notFound(`automation not found: ${autoId}`);
    deps.auth.assertAgentAccess(auth, row.agent_id);

    if (sub === '/runs' && method === 'GET') {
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
    if ((sub === '/run' || sub === '/rerun') && method === 'POST') {
      await deps.scheduler.triggerNow(row.agent_id, autoId, undefined, sub === '/rerun' ? 'rerun' : 'manual');
      sendJson(res, 200, { ok: true, id: autoId, triggered: true });
      return true;
    }
    if (sub === '/webhook' && method === 'GET') {
      const cred = deps.scheduler.getWebhookCredential(row.agent_id, autoId);
      if (!cred) throw notFound(`webhook not found for automation: ${autoId}`);
      sendJson(res, 200, { ok: true, ...cred });
      return true;
    }
    if (sub === '/webhook' && (method === 'PATCH' || method === 'PUT')) {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const updated = deps.scheduler.updateWebhookConfig(row.agent_id, autoId, {
        inboundTokenHeader: body.inboundTokenHeader,
        inboundSignatureHeader: body.inboundSignatureHeader,
        ...(typeof body.targetUrl === 'string' ? { targetUrl: body.targetUrl } : {}),
        ...(body.headers !== undefined && typeof body.headers === 'object' && body.headers !== null && !Array.isArray(body.headers)
          ? { headers: body.headers as Record<string, string> }
          : {}),
        ...(body.rotateSecret === true ? { rotateSecret: true } : {}),
      });
      if (!updated) throw notFound(`webhook not found for automation: ${autoId}`);
      sendJson(res, 200, { ok: true, ...updated });
      return true;
    }
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const rawSchedule = body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
        ? (body.schedule as Record<string, unknown>)
        : undefined;
      const rawTrigger = typeof body.triggerType === 'string'
        ? body.triggerType
        : typeof rawSchedule?.kind === 'string'
          ? rawSchedule.kind
          : undefined;
      if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
        throw badRequest('triggerType must be cron, webhook, event, or manual');
      }
      const triggerType = rawTrigger as 'cron' | 'webhook' | 'event' | 'manual' | undefined;
      const timeZone = typeof body.timeZone === 'string' ? body.timeZone : typeof rawSchedule?.timeZone === 'string' ? rawSchedule.timeZone : undefined;
      const cron =
        typeof body.cron === 'string'
          ? body.cron
          : typeof rawSchedule?.cron === 'string'
            ? rawSchedule.cron
            : undefined;
      if ((triggerType === undefined || triggerType === 'cron') && typeof cron === 'string' && cron.trim().length > 0 && !isValidCron(cron)) {
        throw badRequest('invalid cron expression');
      }
      const unattendedPolicy = parseHttpUnattendedPolicy(body.unattendedPolicy);
      const extraAllowedTools = parseHttpExtraAllowedTools(body.extraAllowedTools, auth.user.role);
      const updated = deps.scheduler.updateAutomation(row.agent_id, autoId, {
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
    if (!sub && method === 'DELETE') {
      deps.scheduler.deleteAutomation(row.agent_id, autoId);
      sendJson(res, 200, { ok: true, id: autoId });
      return true;
    }
  }

  /* ---------------------- Connectors ---------------------- */
  if (pathname === '/local/connectors' || pathname.startsWith('/local/connectors/')) {
    const sub = pathname.slice('/local/connectors'.length);
    const handled = await handleConnectorRoutes(req, res, url, sub, deps.connectors, deps.cuaRelay, {
      oauth: deps.oauth,
      composio: deps.composio,
      bus: deps.bus,
      userId: auth.user.id,
      role: auth.user.role,
      origin,
    });
    if (handled) return true;
  }

  const mobileRpcMatch = /^\/local\/mobile-rpc\/([^/]+)$/.exec(pathname);
  if (mobileRpcMatch && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const rpcMethod = decodeURIComponent(mobileRpcMatch[1]!);
    if (rpcMethod === 'ListMarketplaces') {
      const isAdmin = auth.user.role === 'admin';
      const mkt = getPluginEngine(deps.db, { bus: deps.bus }).listMarketplace();
      const marketplaces = isAdmin
        ? mkt.items
        : mkt.items.map((item) => ({ ...item, config: redactPluginConfig(item.config) }));
      sendJson(res, 200, { marketplaces, registries: mkt.registries, categories: mkt.categories });
      return true;
    }
    if (rpcMethod === 'GetEffectiveUserPlugins') {
      const isAdmin = auth.user.role === 'admin';
      const rawPlugins = getPluginEngine(deps.db, { bus: deps.bus }).getEffectiveUserPlugins();
      const plugins = isAdmin
        ? rawPlugins
        : rawPlugins.map((p) => ({ ...p, config: redactPluginConfig(p.config) }));
      sendJson(res, 200, { plugins });
      return true;
    }
    if (rpcMethod === 'GetAvailableMcpServers') {
      const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
      sendJson(res, 200, { servers: deps.connectors.listInstalledForUser(auth.user.id, role) });
      return true;
    }
    if (rpcMethod === 'SetRokBotMcpToolPermissions') {
      const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
      deps.auth.assertAgentAccess(auth, agentId);
      const patch = body as Parameters<ConnectorsManager['setBotToolPermissions']>[1];
      assertCallerCanSetBotToolPermissions(deps.db, auth.user.role, patch);
      const permissions = deps.connectors.setBotToolPermissions(agentId, patch);
      sendJson(res, 200, { ok: true, permissions });
      return true;
    }
    if (rpcMethod === 'GetRokBotMcpToolPermissions') {
      const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
      deps.auth.assertAgentAccess(auth, agentId);
      const permissions = deps.connectors.getBotToolPermissions(agentId);
      sendJson(res, 200, { ok: true, permissions });
      return true;
    }
    if (rpcMethod === 'ListRokBotLibraryPins') {
      const resData = await deps.rpc.dispatch('listLibraryPins', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'SetRokBotLibraryPin') {
      const resData = await deps.rpc.dispatch('setLibraryPin', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'GetDocumentPayload') {
      const resData = await deps.rpc.dispatch('getDocumentPayload', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'GetCanvasPayload') {
      const canvasId = String(body.canvasId ?? body.id ?? '');
      if (!canvasId) throw badRequest('canvasId required');
      const row = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
      if (!row) throw notFound('canvas not found');
      deps.auth.assertAgentAccess(auth, String(row.agent_id));
      sendJson(res, 200, { ok: true, canvas: mapCanvasRow(row, origin) });
      return true;
    }
    if (rpcMethod === 'ListRokBotAgentTasks') {
      const resData = await deps.rpc.dispatch('getAgentTasks', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'MarkRokBotAgentTaskDone') {
      await deps.rpc.dispatch('markAgentTaskDone', body, auth, req);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (rpcMethod === 'MarkRokBotAgentTaskRead') {
      await deps.rpc.dispatch('markAgentTaskRead', body, auth, req);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (rpcMethod === 'RecordRokBotVoiceCall') {
      const resData = await deps.rpc.dispatch('recordVoiceCall', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'GetRokBotVoiceCall') {
      const resData = await deps.rpc.dispatch('getVoiceCall', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (rpcMethod === 'UploadUserProfilePicture') {
      let dataUrl = '';
      if (typeof body.avatarDataUrl === 'string' && body.avatarDataUrl.trim()) {
        dataUrl = body.avatarDataUrl.trim();
      } else if (typeof body.bytesBase64 === 'string' && body.bytesBase64.trim()) {
        const mime =
          typeof body.mimeType === 'string' && /^image\/(png|jpeg|webp)$/i.test(body.mimeType.trim())
            ? body.mimeType.trim().toLowerCase()
            : 'image/png';
        dataUrl = `data:${mime};base64,${body.bytesBase64.trim().replace(/^data:image\/[^;]+;base64,/i, '')}`;
      } else {
        throw badRequest('avatarDataUrl or bytesBase64 required');
      }
      const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!m) throw badRequest('invalid image format');
      if (Buffer.from(m[2]!, 'base64').length > 3 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 3 MiB');
      const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: dataUrl })!;
      const profile = buildUserProfilePayload(updated);
      deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
      sendJson(res, 200, { ok: true, profile });
      return true;
    }
    if (rpcMethod === 'DeleteRokBotUserProfilePhoto') {
      const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: null })!;
      const profile = buildUserProfilePayload(updated);
      deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
      sendJson(res, 200, { ok: true, profile });
      return true;
    }
    throw notFound(`unknown mobile-rpc method: ${rpcMethod}`);
  }

  if (pathname === '/local/app-intents' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      intents: [
        { name: 'ListRokBotAgents', description: 'List accessible bots and status summaries' },
        { name: 'UpdateRokBotAgent', description: 'Update bot title, instructions, or notification flags' },
        { name: 'SendRokBotUserMessage', description: 'Send a prompt message to a bot' },
        { name: 'GetRokBotSendStatus', description: 'Check prompt acceptance status by clientNonce' },
        { name: 'RunRokBotRoutine', description: 'Trigger an automation routine by agentId and automationId' },
        { name: 'StartRokBotVoiceCall', description: 'Return voice call URL & state for a bot' },
      ],
    });
    return true;
  }

  const appIntentMatch = /^\/local\/app-intents\/([^/]+)$/.exec(pathname);
  if (appIntentMatch && method === 'POST') {
    const intentParam = decodeURIComponent(appIntentMatch[1]!);
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const intentMethod = intentParam === 'execute' && typeof body.intent === 'string' ? body.intent : intentParam;
    if (intentMethod === 'ListRokBotAgents') {
      const recs = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
      sendJson(res, 200, { agents: await deps.db.toAgentSummariesAsync(recs, true) });
      return true;
    }
    if (intentMethod === 'UpdateRokBotAgent') {
      const resData = await deps.rpc.dispatch('updateAgent', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (intentMethod === 'SendRokBotUserMessage') {
      const resData = await deps.rpc.dispatch('sendPrompt', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (intentMethod === 'GetRokBotSendStatus') {
      const resData = await deps.rpc.dispatch('promptAcceptanceStatus', body, auth, req);
      sendJson(res, 200, resData);
      return true;
    }
    if (intentMethod === 'RunRokBotRoutine') {
      const resData = await deps.rpc.dispatch('runAgentAutomationNow', body, auth, req);
      sendJson(res, 200, resData ?? { ok: true });
      return true;
    }
    if (intentMethod === 'StartRokBotVoiceCall') {
      const agentId = String(body.agentId ?? body.id ?? 'main');
      deps.auth.assertAgentAccess(auth, agentId);
      sendJson(res, 200, { ok: true, agentId, wsPath: `/local/voice/realtime?agentId=${encodeURIComponent(agentId)}` });
      return true;
    }
    throw notFound(`unknown app-intent method: ${intentMethod}`);
  }

  if (deps.localExec && pathname.startsWith('/local/exec/')) {
    const handled = await handleLocalExecRoutes(req, res, url, auth, deps.localExec, deps.auth);
    if (handled) return true;
  }

  if (pathname.startsWith('/local/federation/')) {
    const handled = await handleFederationLocalRoutes(req, res, url, auth, deps.db, deps.fetchImpl);
    if (handled) return true;
  }

  if (pathname.startsWith('/local/share/')) {
    const handled = await handleShareRoutes(req, res, url, auth, deps.db, deps.auth);
    if (handled) return true;
  }

  if (deps.oauth && pathname.startsWith('/local/oauth/')) {
    if (pathname === '/local/oauth/start' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const connectorId = String(body.connectorId ?? '').trim();
      const authorizeUrl = String(body.authorizeUrl ?? '').trim();
      const clientId = String(body.clientId ?? '').trim();
      const redirectUri = String(body.redirectUri ?? `${origin}/oauth/callback`).trim();
      if (!connectorId || !authorizeUrl || !clientId) {
        throw badRequest('connectorId, authorizeUrl, and clientId are required');
      }
      const role: 'admin' | 'member' = auth.user.role === 'admin' ? 'admin' : 'member';
      const meta = deps.connectors.getConnectorOwnershipMeta(connectorId);
      if (!meta.exists) {
        throw notFound(`connector not found: ${connectorId}`);
      }
      if (role !== 'admin') {
        const cat = deps.connectors.findCatalogEntry(meta.catalogId ?? connectorId);
        if (
          isHostOnlyConnectorMeta({
            id: connectorId,
            catalogId: meta.catalogId,
            kind: meta.kind,
            category: cat?.category ?? null,
          })
        ) {
          throw forbidden('admin permission required for host-local connector');
        }
        if (meta.ownerUserId !== auth.user.id && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
          throw forbidden('access denied to connector');
        }
      } else if (meta.ownerUserId && meta.ownerUserId !== auth.user.id) {
        throw forbidden('access denied to connector');
      }
      sendJson(
        res,
        200,
        deps.oauth.startAuthorization({
          userId: auth.user.id,
          connectorId,
          authorizeUrl,
          tokenUrl: typeof body.tokenUrl === 'string' ? body.tokenUrl : undefined,
          clientId,
          redirectUri,
          scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
        }),
      );
      return true;
    }
    if (pathname === '/local/oauth/callback' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const result = await deps.oauth.completeCallback({
        state: String(body.state ?? ''),
        code: String(body.code ?? ''),
        label: typeof body.label === 'string' ? body.label : undefined,
        expectedUserId: auth.user.id,
      });
      sendJson(res, 200, result);
      return true;
    }
    if (pathname === '/local/oauth/refresh' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const result = await deps.oauth.refreshAccountToken({
        userId: auth.user.id,
        connectorId: String(body.connectorId ?? ''),
        accountId: String(body.accountId ?? ''),
      });
      sendJson(res, 200, result);
      return true;
    }
  }


  return false;
}
