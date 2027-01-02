import { EffortLevelSchema, type EffortLevel, type ModelRoute, type ScenarioRoute } from '@rokbot/protocol';
import { resolveModelCapabilities } from '../../../kernel/providers/model-policy.js';
import { resolveEffectiveContextWindow } from '../../../kernel/router-profiles.js';
import { sanitizeOAuthErrorMessage } from '../../../kernel/oauth-providers.js';
import { badRequest, forbidden, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { enforceMemberMediaQuota, type LocalRouteContext } from './helpers.js';

export async function handleLocalModelContextRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps } = ctx;

  /* ---------------------------- 1b. Search & Link Preview ---------------------------- */
  if (pathname === '/local/search' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'search', { checkDailySpend: false });
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    sendJson(res, 200, deps.rpc.runSearchMessages(body, 'searchMessages', auth, false));
    return true;
  }

  if (pathname === '/local/search' && method === 'GET') {
    enforceMemberMediaQuota(deps.db, auth, 'search', { checkDailySpend: false });
    const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? '';
    const agentId = url.searchParams.get('agentId') ?? undefined;
    const limitParam = url.searchParams.get('limit');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const includeBotsParam = url.searchParams.get('includeBots');
    const args: Record<string, unknown> = {
      query: q,
      ...(agentId ? { agentId } : {}),
      ...(limitParam ? { limit: Number(limitParam) || 50 } : {}),
      ...(cursor ? { cursor } : {}),
      ...(includeBotsParam !== null ? { includeBots: includeBotsParam !== '0' && includeBotsParam !== 'false' } : {}),
    };
    sendJson(res, 200, deps.rpc.runSearchMessages(args, 'searchMessages', auth, false));
    return true;
  }

  if (pathname === '/local/link-preview' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawUrl = typeof body.url === 'string' ? body.url : '';
    const result = await deps.linkPreview.unfurl({
      url: rawUrl,
      userId: auth.user.id,
      cacheOnly: body.cacheOnly === true,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/link-preview' && method === 'GET') {
    const rawUrl = url.searchParams.get('url') ?? '';
    const cacheOnly = url.searchParams.get('cacheOnly') === '1' || url.searchParams.get('cacheOnly') === 'true';
    const result = await deps.linkPreview.unfurl({
      url: rawUrl,
      userId: auth.user.id,
      cacheOnly,
    });
    sendJson(res, 200, result);
    return true;
  }

  /* ---------------------------- 2-6. Model ---------------------------- */
  if (pathname === '/local/model/summary' && method === 'GET') {
    const canEditDefaultRoute = auth.user.role === 'admin' || auth.hasAdminStepUp;
    const isAdminViewer = auth.user.role === 'admin' || auth.hasAdminStepUp;
    const ownedAgentIds = new Set(deps.db.listOwnedAgentRecords(auth.user.id).map((a) => a.id));
    const pub = deps.router.getPublicResponse(canEditDefaultRoute);
    const cfg = pub.config;
    const syncedCatalogs = deps.router.getSyncedCatalogV2();
    const provMap = new Map(cfg.providers.map((p) => [p.id, p]));
    const profiles = cfg.profiles.map((pr) => {
      const prov = provMap.get(pr.providerId);
      const rawOAuthStatus = prov?.oauthStatus as string | undefined;
      let oauthStatus =
        rawOAuthStatus === 'connected' ||
        rawOAuthStatus === 'expiring' ||
        rawOAuthStatus === 'expired' ||
        rawOAuthStatus === 'error'
          ? (rawOAuthStatus === 'expiring' ? 'connected' : rawOAuthStatus)
          : undefined;
      if (
        (rawOAuthStatus === 'connected' || rawOAuthStatus === 'expiring') &&
        typeof prov?.oauthExpiresAtMs === 'number' &&
        prov.oauthExpiresAtMs <= Date.now()
      ) {
        oauthStatus = 'expired';
      }
      return {
        id: pr.id,
        name: pr.name,
        providerId: pr.providerId,
        providerName: prov?.name ?? pr.providerId,
        model: pr.model,
        authType: prov?.authType ?? ('api-key' as const),
        ...(isAdminViewer && prov?.accountLabel ? { accountLabel: prov.accountLabel } : {}),
        ...(isAdminViewer && oauthStatus ? { oauthStatus } : {}),
        ...(isAdminViewer && typeof prov?.oauthExpiresAtMs === 'number'
          ? { oauthExpiresAtMs: prov.oauthExpiresAtMs }
          : {}),
        ...(pr.efforts && pr.efforts.length > 0
          ? { efforts: pr.efforts }
          : (() => {
              const inferred = resolveModelCapabilities(pr.model).efforts;
              return {
                efforts: (inferred.length > 0
                  ? ['default', ...inferred]
                  : ['default', 'low', 'medium', 'high']) as EffortLevel[],
              };
            })()),
        contextWindowTokens:
          pr.contextWindowTokens !== undefined && pr.contextWindowTokens > 0
            ? pr.contextWindowTokens
            : resolveEffectiveContextWindow(pr, prov, {
                dataDir: deps.db.dataDir,
                syncedCatalogs,
              }),
        ...(pr.summaryThresholdTokens !== undefined ? { summaryThresholdTokens: pr.summaryThresholdTokens } : {}),
      };
    });
    const scopedBotRoutes: Record<string, ModelRoute> = {};
    for (const [aid, route] of Object.entries(cfg.botRoutes ?? {})) {
      if (ownedAgentIds.has(aid) && route) {
        scopedBotRoutes[aid] = route;
      }
    }
    const scopedBotVoiceRoutes: Record<string, ScenarioRoute> = {};
    for (const [aid, route] of Object.entries(cfg.botVoiceRoutes ?? {})) {
      if (ownedAgentIds.has(aid) && route) {
        scopedBotVoiceRoutes[aid] = route;
      }
    }
    const scopedBotReviewRoutes: Record<string, ScenarioRoute> = {};
    for (const [aid, route] of Object.entries(cfg.botReviewRoutes ?? {})) {
      if (ownedAgentIds.has(aid) && route) {
        scopedBotReviewRoutes[aid] = route;
      }
    }
    sendJson(res, 200, {
      ok: true,
      revision: pub.reload.revision,
      defaultRoute: cfg.defaultRoute,
      botRoutes: scopedBotRoutes,
      voiceCallRoute: cfg.scenarioRoutes?.voiceCall ?? null,
      botVoiceRoutes: scopedBotVoiceRoutes,
      botReviewRoutes: scopedBotReviewRoutes,
      profiles,
      canEditDefaultRoute,
    });
    return true;
  }

  if (pathname === '/local/model/default-route' && method === 'POST') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin authorization required');
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!('profileId' in body)) {
      throw badRequest('profileId is required (string or null)');
    }
    const profileId = body.profileId === null ? null : typeof body.profileId === 'string' ? body.profileId.trim() : undefined;
    if (profileId === undefined || profileId === '') {
      throw badRequest('profileId must be a non-empty string or null');
    }
    let effort: EffortLevel = 'default';
    if (body.effort !== undefined) {
      const parsedEffort = EffortLevelSchema.safeParse(body.effort);
      if (!parsedEffort.success) {
        throw badRequest(`invalid effort level: ${String(body.effort)}`);
      }
      effort = parsedEffort.data;
    }

    const mutated = deps.db.mutateModelConfig<ModelRoute | null>((cfg) => {
      if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
        throw badRequest(`unknown profileId: ${profileId}`);
      }
      const nextDefaultRoute: ModelRoute | null =
        profileId === null
          ? null
          : {
              profileId,
              effort: body.effort !== undefined ? effort : cfg.defaultRoute?.effort ?? 'default',
              fallbacks: cfg.defaultRoute?.fallbacks ?? [],
            };
      cfg.defaultRoute = nextDefaultRoute;
      return { config: cfg, result: nextDefaultRoute };
    });

    deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      defaultRoute: mutated.result,
      revision: String(mutated.revision),
    });
    return true;
  }

  if (pathname === '/local/model/voice-call-route' && method === 'POST') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin authorization required');
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!('profileId' in body)) {
      throw badRequest('profileId is required (string or null)');
    }
    const profileId =
      body.profileId === null
        ? null
        : typeof body.profileId === 'string'
          ? body.profileId.trim()
          : undefined;
    if (profileId === undefined || profileId === '') {
      throw badRequest('profileId must be a non-empty string or null');
    }
    let effort: EffortLevel = 'default';
    if (body.effort !== undefined) {
      const parsedEffort = EffortLevelSchema.safeParse(body.effort);
      if (!parsedEffort.success) {
        throw badRequest(`invalid effort level: ${String(body.effort)}`);
      }
      effort = parsedEffort.data;
    }

    const mutated = deps.db.mutateModelConfig<ScenarioRoute | null>((cfg) => {
      if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
        throw badRequest(`unknown profileId: ${profileId}`);
      }
      cfg.scenarioRoutes = cfg.scenarioRoutes ?? {};
      if (profileId === null) {
        delete cfg.scenarioRoutes.voiceCall;
        return { config: cfg, result: null };
      }
      const nextRoute: ScenarioRoute = {
        profileId,
        effort: body.effort !== undefined ? effort : cfg.scenarioRoutes.voiceCall?.effort ?? 'default',
      };
      cfg.scenarioRoutes.voiceCall = nextRoute;
      return { config: cfg, result: nextRoute };
    });

    deps.hotReloadConfig?.('models');
    deps.bus.publish('model-config', {
      revision: String(mutated.revision),
      updatedAt: mutated.updatedAt,
      scope: 'models',
    });
    sendJson(res, 200, {
      ok: true,
      voiceCallRoute: mutated.result,
      revision: String(mutated.revision),
    });
    return true;
  }

  if (pathname === '/local/model/oauth/refresh' && method === 'POST') {
    if (auth.user.role !== 'admin' && !auth.hasAdminStepUp) {
      throw forbidden('admin access required');
    }
    if (!deps.modelOAuth) {
      sendJson(res, 503, { error: 'model OAuth manager unavailable' });
      return true;
    }
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    const directAccountId = typeof body.oauthAccountId === 'string' ? body.oauthAccountId.trim() : '';
    if (!profileId && !providerId && !directAccountId) {
      throw badRequest('profileId, providerId, or oauthAccountId is required');
    }

    const cfg = deps.router.getPublicResponse(true).config;
    let resolvedAccountId = directAccountId;
    if (!resolvedAccountId && profileId) {
      const prof = cfg.profiles.find((p) => p.id === profileId);
      if (!prof) throw notFound(`profile not found: ${profileId}`);
      const prov = cfg.providers.find((p) => p.id === prof.providerId);
      if (!prov) throw notFound(`provider not found: ${prof.providerId}`);
      if (prov.authType !== 'oauth' || !prov.oauthAccountId) {
        throw badRequest(`profile ${profileId} does not use OAuth`);
      }
      resolvedAccountId = prov.oauthAccountId;
    } else if (!resolvedAccountId && providerId) {
      const prov = cfg.providers.find((p) => p.id === providerId);
      if (!prov) throw notFound(`provider not found: ${providerId}`);
      if (prov.authType !== 'oauth' || !prov.oauthAccountId) {
        throw badRequest(`provider ${providerId} does not use OAuth`);
      }
      resolvedAccountId = prov.oauthAccountId;
    }

    let account;
    try {
      account = await deps.modelOAuth.refreshAccount(resolvedAccountId);
    } catch (err) {
      const safeMsg = sanitizeOAuthErrorMessage(err);
      if (err instanceof HttpError) {
        throw new HttpError(err.status, safeMsg);
      }
      throw new HttpError(502, safeMsg);
    }
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      account,
      revision: deps.router.getPublicResponse(true).reload.revision,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (pathname === '/local/model' && method === 'GET') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    sendJson(res, 200, deps.router.getPublicResponse(true));
    return true;
  }

  if (pathname === '/local/model' && method === 'PUT') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
    const migrate = Boolean(body?.migrateLegacyRouting);
    const updated = deps.router.updateConfig(body, migrate);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...updated,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (pathname === '/local/model/catalog' && method === 'POST') {
    await readJson(req, 64 * 1024);
    sendJson(res, 200, deps.router.listCatalog());
    return true;
  }

  if (pathname === '/local/model/sync' && method === 'POST') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.router.syncCatalog({
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      apiFormat:
        body.apiFormat === 'openai' || body.apiFormat === 'openai-responses' || body.apiFormat === 'anthropic'
          ? body.apiFormat
          : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/model/test' && method === 'POST') {
    if (!auth.hasAdminStepUp) throw forbidden('admin authorization required');
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const result = await deps.router.testProfile({
      profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      apiFormat:
        body.apiFormat === 'openai' ||
        body.apiFormat === 'openai-responses' ||
        body.apiFormat === 'anthropic' ||
        body.apiFormat === 'demo'
          ? body.apiFormat
          : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/model/reload/force' && method === 'POST') {
    deps.auth.assertAdmin(auth);
    await readJson(req, 32 * 1024);
    const reloaded = deps.hotReloadConfig?.('models');
    if (reloaded?.reload) {
      sendJson(res, 202, {
        ok: true,
        reload: reloaded.reload,
        pid: reloaded.pid,
        uptimeSec: reloaded.uptimeSec,
      });
    } else {
      const row = deps.db.getModelConfigRow();
      const reload = deps.db.saveModelConfig(row.config, 'ok', null);
      sendJson(res, 202, { ok: true, reload, pid: process.pid, uptimeSec: Math.round(process.uptime()) });
    }
    return true;
  }

  /* ---------------------------- 7-9. Context ---------------------------- */
  if (pathname === '/local/context/overview' && method === 'GET') {
    sendJson(res, 200, deps.rpc.internalLocalApplicationRpc('rokbot.context.overview', {}, auth));
    return true;
  }

  const ctxWorkerMatch = /^\/local\/context\/([^/]+)\/workers\/(?:([^/]+)\/)?(compact|reset)$/.exec(pathname);
  if (ctxWorkerMatch && method === 'POST') {
    const agentId = decodeURIComponent(ctxWorkerMatch[1]!);
    const subagentId = ctxWorkerMatch[2] ? decodeURIComponent(ctxWorkerMatch[2]) : undefined;
    const action = ctxWorkerMatch[3]!;
    deps.auth.assertAgentAccess(auth, agentId);
    if (action === 'compact') {
      if (!subagentId) {
        sendJson(res, 200, await deps.kernel.compactAllWorkers(agentId));
        return true;
      }
      sendJson(res, 200, await deps.kernel.compactWorkerContext(agentId, subagentId));
      return true;
    }
    sendJson(res, 200, deps.kernel.resetWorkerContext(agentId, subagentId));
    return true;
  }

  const ctxMatch = /^\/local\/context\/([^/]+)(\/compact|\/slim)?$/.exec(pathname);
  if (ctxMatch) {
    const agentId = decodeURIComponent(ctxMatch[1]!);
    if (ctxMatch[2] === '/compact' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      deps.auth.assertAgentAccess(auth, agentId);
      const rawScope = typeof body.scope === 'string' ? body.scope : 'main';
      const scope = rawScope === 'workers' || rawScope === 'all' ? rawScope : 'main';
      sendJson(
        res,
        200,
        await deps.kernel.compactScopedContext(agentId, scope, {
          force: body.force !== false,
          ...(typeof body.resetIdleWorkers === 'boolean' ? { resetIdleWorkers: body.resetIdleWorkers } : {}),
        }),
      );
      return true;
    }
    if (ctxMatch[2] === '/slim' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      deps.auth.assertAgentAccess(auth, agentId);
      let keepRecentMessages: number | undefined;
      if (body.keepRecentMessages !== undefined) {
        if (
          typeof body.keepRecentMessages !== 'number' ||
          !Number.isFinite(body.keepRecentMessages) ||
          !Number.isInteger(body.keepRecentMessages) ||
          body.keepRecentMessages < 0
        ) {
          throw badRequest('keepRecentMessages must be a non-negative finite integer');
        }
        keepRecentMessages = Math.min(10_000, Math.max(0, body.keepRecentMessages));
      }
      sendJson(
        res,
        200,
        await deps.kernel.slimLegacyContext(agentId, {
          ...(keepRecentMessages !== undefined ? { keepRecentMessages } : {}),
          ...(typeof body.archiveToSubagentHistory === 'boolean'
            ? { archiveToSubagentHistory: body.archiveToSubagentHistory }
            : {}),
        }),
      );
      return true;
    }
    if (!ctxMatch[2] && method === 'GET') {
      const includeItems = url.searchParams.get('includeItems') === '1';
      const category = url.searchParams.get('category') ?? 'all';
      const workerId = url.searchParams.get('workerId') ?? undefined;
      sendJson(
        res,
        200,
        deps.rpc.internalLocalApplicationRpc(
          'rokbot.context.inspect',
          { agentId, includeItems, category, ...(workerId ? { workerId } : {}) },
          auth,
        ),
      );
      return true;
    }
  }


  return false;
}
