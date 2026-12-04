import {
  readProactiveSettings,
  resolveEffectiveBotProactiveConfig,
  writeProactiveSettings,
} from './proactive-settings.mjs';
import { check, jsonBody, sendJson } from './security.mjs';
import { PRIMARY_USER_ID } from './tenants.mjs';

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function validAgentId(id) {
  const clean = typeof id === 'string' ? id.trim() : '';
  check(AGENT_ID_RE.test(clean), 400, 'Bot ID 无效');
  return clean;
}

/**
 * Shared HTTP route handler for Bot Task Progress and Persona-Adaptive Proactive Interactions,
 * serving both Admin Console (`/admin/api/tasks/*`, `/admin/api/proactive/*`) and
 * Desktop/Web/Mobile clients (`/local/tasks/*`, `/local/proactive/*`) with strict tenant isolation.
 */
export function createTasksProactiveApi({
  dataDir,
  hostCall,
  canAccessAgent,
  listAccessibleAgentIds,
  limiter = null,
}) {
  const rpc = (action, payload = {}, timeoutMs = 15_000) => hostCall('localApplicationRpc', {
    action,
    ...payload,
  }, { signal: AbortSignal.timeout(timeoutMs) });

  async function handleTasksAndProactive({
    request,
    response,
    path,
    prefix,
    userId = PRIMARY_USER_ID,
    rateKey = userId,
    url = null,
  }) {
    const method = request.method;
    const rel = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    if (!rel) return false;

    // 1. Task Progress endpoints: <prefix>/tasks/...
    if (rel === '/tasks/overview' && method === 'GET') {
      const agentIds = await listAccessibleAgentIds(userId);
      const data = await rpc('rokbot.task-progress.list', { agentIds }).catch(() => ({ items: [] }));
      return sendJson(response, 200, { ok: true, items: data?.items ?? [] });
    }

    const taskDetail = /^\/tasks\/([A-Za-z0-9_-]{1,128})$/.exec(rel);
    if (taskDetail && method === 'GET') {
      const agentId = validAgentId(taskDetail[1]);
      check(canAccessAgent(userId, agentId), 404, 'Bot 不存在');
      const snapshot = await rpc('rokbot.task-progress.get', { agentId }).catch(() => null);
      return sendJson(response, 200, { ok: true, snapshot });
    }

    const taskMutate = /^\/tasks\/([A-Za-z0-9_-]{1,128})\/mutate$/.exec(rel);
    if (taskMutate && method === 'POST') {
      const agentId = validAgentId(taskMutate[1]);
      check(canAccessAgent(userId, agentId), 404, 'Bot 不存在');
      limiter?.check(`tasks-mutate:${rateKey}`, 120);
      const body = await jsonBody(request, 32 * 1024);
      const result = await rpc('rokbot.task-progress.mutate', { agentId, payload: body });
      return sendJson(response, 200, result);
    }

    const taskNudge = /^\/tasks\/([A-Za-z0-9_-]{1,128})\/nudge$/.exec(rel);
    if (taskNudge && method === 'POST') {
      const agentId = validAgentId(taskNudge[1]);
      check(canAccessAgent(userId, agentId), 404, 'Bot 不存在');
      limiter?.check(`tasks-nudge:${rateKey}`, 20);
      const body = await jsonBody(request, 16 * 1024, { allowEmpty: true });
      const result = await rpc('rokbot.task-progress.nudge', { agentId, payload: body ?? {} }, 90_000);
      return sendJson(response, 200, result);
    }

    // 2. Proactive Interaction endpoints: <prefix>/proactive/...
    if (rel === '/proactive/settings' && method === 'GET') {
      const settings = await readProactiveSettings(dataDir, userId);
      const agentIds = await listAccessibleAgentIds(userId);
      const overview = await rpc('rokbot.proactive.overview', { agentIds }).catch(() => ({ items: [] }));
      const items = (overview?.items ?? []).map((item) => ({
        ...item,
        effective: resolveEffectiveBotProactiveConfig(settings, item.agentId),
      }));
      return sendJson(response, 200, { ok: true, settings, bots: items });
    }

    if (rel === '/proactive/settings' && method === 'PUT') {
      limiter?.check(`proactive-settings:${rateKey}`, 60);
      const body = await jsonBody(request, 128 * 1024);
      if (body?.bots && typeof body.bots === 'object' && !Array.isArray(body.bots)) {
        for (const botId of Object.keys(body.bots)) {
          check(AGENT_ID_RE.test(botId), 400, `Bot ID 无效: ${botId}`);
          check(canAccessAgent(userId, botId), 404, `Bot 不存在: ${botId}`);
        }
      }
      const saved = await writeProactiveSettings(dataDir, body, userId);
      await rpc('rokbot.proactive.reload', {}, 5_000).catch(() => null);
      const agentIds = await listAccessibleAgentIds(userId);
      const overview = await rpc('rokbot.proactive.overview', { agentIds }).catch(() => ({ items: [] }));
      return sendJson(response, 200, { ok: true, settings: saved, bots: overview?.items ?? [] });
    }

    if (rel === '/proactive/history' && method === 'GET') {
      const parsedUrl = url ?? new URL(request.url, 'http://localhost');
      const filterAgentId = parsedUrl.searchParams.get('agentId')?.trim() || '';
      const limit = Number(parsedUrl.searchParams.get('limit') || '50');
      if (filterAgentId) {
        check(AGENT_ID_RE.test(filterAgentId), 400, 'Bot ID 无效');
        check(canAccessAgent(userId, filterAgentId), 404, 'Bot 不存在');
      }
      const agentIds = await listAccessibleAgentIds(userId);
      const data = await rpc('rokbot.proactive.history', {
        ...(filterAgentId ? { agentId: filterAgentId } : {}),
        agentIds,
        limit: Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 50,
      }).catch(() => ({ items: [] }));
      return sendJson(response, 200, { ok: true, items: data?.items ?? [] });
    }

    const proactiveTrigger = /^\/proactive\/([A-Za-z0-9_-]{1,128})\/trigger$/.exec(rel);
    if (proactiveTrigger && method === 'POST') {
      const agentId = validAgentId(proactiveTrigger[1]);
      check(canAccessAgent(userId, agentId), 404, 'Bot 不存在');
      limiter?.check(`proactive-trigger:${rateKey}`, 10);
      const body = await jsonBody(request, 16 * 1024, { allowEmpty: true });
      const result = await rpc('rokbot.proactive.trigger', { agentId, payload: body ?? {} }, 90_000);
      return sendJson(response, 200, result);
    }

    return false;
  }

  return { handleTasksAndProactive };
}
