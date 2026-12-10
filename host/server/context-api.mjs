import { resolveAutoCompactionThreshold } from '../runtime/auto-compaction.mjs';
import { check, jsonBody, sendJson } from './security.mjs';
import { PRIMARY_USER_ID } from './tenants.mjs';

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function validAgentId(id) {
  const clean = typeof id === 'string' ? id.trim() : '';
  check(AGENT_ID_RE.test(clean), 400, 'Bot ID 无效');
  return clean;
}

function resolveModelInfoForAgent(modelPublic, agentId) {
  if (!modelPublic) return null;
  const route = modelPublic.botRoutes?.[agentId] ?? modelPublic.defaultRoute ?? null;
  const profileId = route?.profileId ?? null;
  const profile = profileId ? (modelPublic.profiles ?? []).find(p => p?.id === profileId) : null;
  const provider = profile?.providerId ? (modelPublic.providers ?? []).find(p => p?.id === profile.providerId) : null;
  const eff = profile?.effectiveContext ?? null;
  const contextWindowTokens = eff?.contextWindowTokens ?? profile?.contextWindowTokens ?? modelPublic.contextWindowTokens ?? 0;
  const summaryThresholdTokens = eff?.summaryThresholdTokens ?? profile?.summaryThresholdTokens ?? 0;
  return {
    model: profile?.model ?? modelPublic.model ?? null,
    providerName: provider?.name ?? null,
    apiFormat: provider?.apiFormat ?? modelPublic.apiFormat ?? null,
    contextWindowTokens,
    summaryThresholdTokens,
  };
}

function computeHealth(usedTokens, contextWindowTokens, thresholdTokens) {
  if (usedTokens <= 0) return contextWindowTokens > 0 ? 'healthy' : 'unknown';
  if (Number.isSafeInteger(thresholdTokens) && thresholdTokens > 0) {
    if (usedTokens >= thresholdTokens) return 'over_threshold';
    if (usedTokens >= thresholdTokens * 0.8) return 'near_threshold';
  }
  if (Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0 && usedTokens >= contextWindowTokens * 0.6) {
    return 'elevated';
  }
  return 'healthy';
}

function enrichInspection(result, { agentId, autoCompactionSettings, modelPublic }) {
  if (!result || typeof result !== 'object') return result;
  const acConfig = result.compaction?.config ?? autoCompactionSettings?.current?.() ?? null;
  const routeInfo = resolveModelInfoForAgent(modelPublic, agentId);
  const contextWindowTokens =
    (Number.isSafeInteger(result.contextWindowTokens) && result.contextWindowTokens > 0 ? result.contextWindowTokens : 0) ||
    (routeInfo?.contextWindowTokens ?? 0);
  const model = result.model || routeInfo?.model || null;
  const providerName = result.providerName || routeInfo?.providerName || null;
  const apiFormat = result.apiFormat || routeInfo?.apiFormat || null;
  const usedTokens = Number.isFinite(result.usedTokens) && result.usedTokens >= 0 ? result.usedTokens : 0;

  let compaction = result.compaction;
  if ((!compaction || !compaction.thresholdTokens) && acConfig) {
    const resolved = resolveAutoCompactionThreshold({
      config: acConfig,
      contextWindowTokens,
      modelSummaryThresholdTokens: routeInfo?.summaryThresholdTokens ?? 0,
      apiFormat: apiFormat ?? undefined,
      model: model ?? undefined,
    });
    const thresholdPercentOfWindow =
      contextWindowTokens > 0 && resolved.threshold
        ? Math.round((resolved.threshold / contextWindowTokens) * 1000) / 10
        : null;
    compaction = {
      ...(compaction ?? {}),
      enabled: resolved.enabled,
      thresholdTokens: resolved.threshold,
      rawThresholdTokens: resolved.rawThreshold,
      thresholdPercentOfWindow,
      thresholdSource: resolved.source,
      capTokens: resolved.cap,
      capSource: resolved.capSource,
      capped: resolved.capped,
      outputReserve: resolved.outputReserve,
      inputBudget: resolved.inputBudget,
      idleMs: acConfig.idleMs ?? null,
      minGrowthTokens: acConfig.minGrowthTokens ?? null,
      config: acConfig,
    };
  }

  const remainingTokens = contextWindowTokens > 0 ? Math.max(0, contextWindowTokens - usedTokens) : (result.remainingTokens ?? 0);
  const usagePercent =
    contextWindowTokens > 0 ? Math.min(100, Math.round((usedTokens / contextWindowTokens) * 1000) / 10) : (result.usagePercent ?? 0);
  const health = computeHealth(usedTokens, contextWindowTokens, compaction?.thresholdTokens ?? 0);

  return {
    ...result,
    model,
    providerName,
    apiFormat,
    contextWindowTokens,
    remainingTokens,
    usagePercent,
    health,
    compaction,
    breakdown: result.breakdown
      ? { ...result.breakdown, remainingTokens }
      : result.breakdown,
  };
}

/**
 * Shared HTTP route handler for Bot Context Window Inspection & Forced Compaction,
 * serving both Admin Console (`/admin/api/context/*`) and Desktop/Web/Mobile clients
 * (`/local/context/*`) with tenant isolation.
 */
export function createContextApi({
  hostCall,
  canAccessAgent,
  listAccessibleAgentIds,
  autoCompactionSettings = null,
  models = null,
  limiter = null,
}) {
  const rpc = (action, payload = {}, timeoutMs = 15_000) =>
    hostCall('localApplicationRpc', { action, ...payload }, { signal: AbortSignal.timeout(timeoutMs) });

  async function handleContext({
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

    if (rel === '/context/overview' && method === 'GET') {
      const agentIds = await listAccessibleAgentIds(userId);
      const data = await rpc('rokbot.context.overview', { agentIds }).catch(() => ({ items: [] }));
      const modelPublic = await models?.publicConfig?.().catch(() => null);
      const items = (data?.items ?? []).map(item =>
        enrichInspection(item, { agentId: item.agentId, autoCompactionSettings, modelPublic }),
      );
      return sendJson(response, 200, { ok: true, items });
    }

    const compactMatch = /^\/context\/([A-Za-z0-9_-]{1,128})\/compact$/.exec(rel);
    if (compactMatch && method === 'POST') {
      const agentId = validAgentId(compactMatch[1]);
      check(canAccessAgent(userId, agentId), 404, 'Bot 不存在');
      limiter?.check(`context-compact:${rateKey}:${agentId}`, 6, 10 * 60_000);
      const body = await jsonBody(request, 8 * 1024, { allowEmpty: true });
      const force = body?.force !== false;
      const result = await rpc('rokbot.context.compact', { agentId, force }, 300_000);
      const [raw, modelPublic] = await Promise.all([
        rpc('rokbot.context.inspect', { agentId, includeItems: true, category: 'all' }).catch(() => null),
        models?.publicConfig?.().catch(() => null),
      ]);
      const snapshot = raw ? enrichInspection(raw, { agentId, autoCompactionSettings, modelPublic }) : null;
      return sendJson(response, 200, {
        ...result,
        ...(snapshot ? { snapshot } : {}),
        message: result?.interruptedActiveRun ? '已中断当前任务并强制压缩上下文' : '上下文已压缩',
      });
    }

    const detailMatch = /^\/context\/([A-Za-z0-9_-]{1,128})$/.exec(rel);
    if (detailMatch && method === 'GET') {
      const agentId = validAgentId(detailMatch[1]);
      check(canAccessAgent(userId, agentId), 404, 'Bot 不存在');
      const parsedUrl = url ?? new URL(request.url, 'http://localhost');
      const includeItemsRaw = parsedUrl.searchParams.get('includeItems');
      const includeItems = includeItemsRaw !== '0' && includeItemsRaw !== 'false';
      const category = parsedUrl.searchParams.get('category')?.trim() || 'all';
      const [raw, modelPublic] = await Promise.all([
        rpc('rokbot.context.inspect', { agentId, includeItems, category }),
        models?.publicConfig?.().catch(() => null),
      ]);
      const enriched = enrichInspection(raw, { agentId, autoCompactionSettings, modelPublic });
      return sendJson(response, 200, enriched);
    }

    return false;
  }

  return { handleContext };
}
