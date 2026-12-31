import { FREE_MODEL_PRESETS, quickConnectPreset, type QuickConnectBody } from '../../../kernel/model-presets.js';
import { COMMON_PROVIDER_CATALOG } from '../../../kernel/provider-catalog.js';
import { ProviderPluginManager } from '../../../kernel/provider-plugins.js';
import { sanitizeOAuthErrorMessage } from '../../../kernel/oauth-providers.js';
import { QuotaHistoryRange } from '../../../kernel/oauth-quota.js';
import { badRequest, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import type { AdminRouteContext } from './context.js';
import { syncBoundMediaFromModelConfig } from './media-helpers.js';

export async function handleAdminModelsOAuthPluginsRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  /* -------------------------- Model OAuth Routes -------------------------- */
  if (sub === '/model/oauth/catalog' && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    sendJson(res, 200, { ok: true, ...deps.modelOAuth.listCatalog() });
    return true;
  }

  if (sub === '/model/oauth/accounts' && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    sendJson(res, 200, { ok: true, accounts: deps.modelOAuth.listAccounts() });
    return true;
  }

  if (sub === '/model/oauth/start' && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const oauthProviderId = typeof body.oauthProviderId === 'string' ? body.oauthProviderId.trim() : '';
    if (!oauthProviderId) throw badRequest('oauthProviderId is required');
    const origin = deps.origin ?? `${url.protocol}//${url.host}`;
    const result = await deps.modelOAuth.startSession({
      oauthProviderId,
      adminUserId: auth.user.id,
      origin,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      providerName: typeof body.providerName === 'string' ? body.providerName : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      apiFormat: typeof body.apiFormat === 'string' ? body.apiFormat : undefined,
      clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
      clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : undefined,
      authUrl: typeof body.authUrl === 'string' ? body.authUrl : undefined,
      tokenUrl: typeof body.tokenUrl === 'string' ? body.tokenUrl : undefined,
      exchangeUrl: typeof body.exchangeUrl === 'string' ? body.exchangeUrl : undefined,
      flowType: body.flowType === 'device' || body.flowType === 'pkce' ? body.flowType : undefined,
      scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
      redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : undefined,
      autoCreateProfiles: typeof body.autoCreateProfiles === 'boolean' ? body.autoCreateProfiles : undefined,
      models: Array.isArray(body.models) ? body.models.map(String) : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  const oauthSessMatch = /^\/model\/oauth\/sessions\/([^/]+)$/.exec(sub);
  if (oauthSessMatch && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const sessionId = decodeURIComponent(oauthSessMatch[1]!);
    const statusRes = await deps.modelOAuth.getSessionStatus(sessionId);
    if (statusRes.newlyCompleted) {
      deps.hotReloadConfig?.('models');
    }
    sendJson(res, 200, statusRes);
    return true;
  }

  if (sub === '/model/oauth/complete' && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const result = await deps.modelOAuth.completeCallbackOrManual({
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      state: typeof body.state === 'string' ? body.state : undefined,
      code: typeof body.code === 'string' ? body.code : undefined,
      callbackUrl: typeof body.callbackUrl === 'string' ? body.callbackUrl : undefined,
      token: typeof body.token === 'string' ? body.token : undefined,
      accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel : undefined,
      adminUserId: auth.user.id,
      models: Array.isArray(body.models) ? body.models.map(String) : undefined,
    });
    const syncedCatalog = deps.router.getSyncedCatalogV2()[result.providerId];
    syncBoundMediaFromModelConfig(deps.db);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...result,
      syncedModelsCount: syncedCatalog?.models?.length ?? 0,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/oauth/quotas' && method === 'GET') {
    if (!deps.oauthQuota) {
      sendJson(res, 200, { ok: true, cards: [] });
      return true;
    }
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const rawRange = url.searchParams.get('range');
    const range: QuotaHistoryRange =
      rawRange === '7d' || rawRange === '30d' ? rawRange : 'cycle';
    const cards = await deps.oauthQuota.listAllQuotaCards({ refresh, range });
    sendJson(res, 200, { ok: true, cards });
    return true;
  }

  if (sub === '/model/oauth/accounts/import' && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const payload =
      body.account && typeof body.account === 'object' && !Array.isArray(body.account)
        ? (body.account as Record<string, unknown>)
        : body;
    const imported = deps.modelOAuth.importAccountPayload(payload, auth.user.id);
    let syncedModelsCount = 0;
    try {
      const syncRes = await Promise.race([
        deps.router.syncCatalog({ providerId: imported.providerId, autoImportChatProfiles: true }),
        new Promise<null>((resolve) => {
          const t = setTimeout(() => resolve(null), 6_000);
          t.unref?.();
        }),
      ]);
      if (syncRes && Array.isArray(syncRes.models)) syncedModelsCount = syncRes.models.length;
    } catch {
      // non-fatal
    }
    if (deps.oauthQuota) {
      void deps.oauthQuota.fetchAndRecordQuota(imported.account.id, { force: true }).catch(() => {});
    }
    syncBoundMediaFromModelConfig(deps.db);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      ...imported,
      syncedModelsCount,
      config: deps.router.getPublicResponse(true).config,
      pid: reloaded?.pid ?? process.pid,
    });
    return true;
  }

  const oauthQuotaMatch = /^\/model\/oauth\/accounts\/([^/]+)\/quota$/.exec(sub);
  if (oauthQuotaMatch && method === 'POST') {
    if (!deps.oauthQuota) throw notFound('OAuth quota service unavailable');
    const accountId = decodeURIComponent(oauthQuotaMatch[1]!);
    const rawRange = url.searchParams.get('range');
    const range: QuotaHistoryRange =
      rawRange === '7d' || rawRange === '30d' ? rawRange : 'cycle';
    const card = await deps.oauthQuota.fetchAndRecordQuota(accountId, { force: true, range });
    sendJson(res, 200, { ok: true, card });
    return true;
  }

  const oauthActivateMatch = /^\/model\/oauth\/accounts\/([^/]+)\/activate$/.exec(sub);
  if (oauthActivateMatch && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthActivateMatch[1]!);
    const account = deps.modelOAuth.activateAccount(accountId);
    syncBoundMediaFromModelConfig(deps.db);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      account,
      config: deps.router.getPublicResponse(true).config,
      pid: reloaded?.pid ?? process.pid,
    });
    return true;
  }

  const oauthPolicyMatch = /^\/model\/oauth\/accounts\/([^/]+)\/policy$/.exec(sub);
  if (oauthPolicyMatch && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthPolicyMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const policyPatch =
      body.policy && typeof body.policy === 'object' && !Array.isArray(body.policy)
        ? (body.policy as Record<string, unknown>)
        : body;
    const account = deps.modelOAuth.updateAccountPolicy(accountId, policyPatch);
    sendJson(res, 200, { ok: true, account });
    return true;
  }

  const oauthExportMatch = /^\/model\/oauth\/accounts\/([^/]+)\/export$/.exec(sub);
  if (oauthExportMatch && method === 'GET') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthExportMatch[1]!);
    const payload = deps.modelOAuth.exportAccountPayload(accountId);
    if (url.searchParams.get('download') === '1') {
      const safeName = String(payload.accountLabel || accountId).replace(/[^a-zA-Z0-9._@-]+/g, '_');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="rokbot-oauth-${safeName}.json"`,
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(payload, null, 2));
      return true;
    }
    sendJson(res, 200, payload);
    return true;
  }

  if (sub === '/model/oauth/refresh-all' && method === 'POST') {
    if (!deps.modelOAuth) {
      sendJson(res, 503, { error: 'model OAuth manager unavailable' });
      return true;
    }
    await readJson(req, 16 * 1024).catch(() => ({}));
    const accounts = deps.modelOAuth.listAccounts();
    const results: Array<{
      id: string;
      providerId: string;
      accountLabel: string;
      ok: boolean;
      status?: string;
      expiresAtMs?: number | null;
      error?: string;
    }> = [];
    let refreshed = 0;
    let failed = 0;
    for (const acc of accounts) {
      try {
        const updated = await deps.modelOAuth.refreshAccount(acc.id);
        refreshed += 1;
        results.push({
          id: updated.id,
          providerId: updated.providerId,
          accountLabel: updated.accountLabel,
          ok: true,
          status: updated.status,
          expiresAtMs: updated.expiresAtMs,
        });
      } catch (err) {
        failed += 1;
        results.push({
          id: acc.id,
          providerId: acc.providerId,
          accountLabel: acc.accountLabel,
          ok: false,
          status: 'error',
          error: sanitizeOAuthErrorMessage(err),
        });
      }
    }
    const reloaded = refreshed > 0 ? deps.hotReloadConfig?.('models') : undefined;
    sendJson(res, 200, {
      ok: true,
      refreshed,
      failed,
      results,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  const oauthRefreshMatch = /^\/model\/oauth\/accounts\/([^/]+)\/refresh$/.exec(sub);
  if (oauthRefreshMatch && method === 'POST') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    await readJson(req, 16 * 1024).catch(() => ({}));
    const accountId = decodeURIComponent(oauthRefreshMatch[1]!);
    let account;
    try {
      account = await deps.modelOAuth.refreshAccount(accountId);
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
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  const oauthDelMatch = /^\/model\/oauth\/accounts\/([^/]+)$/.exec(sub);
  if (oauthDelMatch && method === 'DELETE') {
    if (!deps.modelOAuth) throw notFound('model OAuth manager unavailable');
    const accountId = decodeURIComponent(oauthDelMatch[1]!);
    const removeProvider = url.searchParams.get('removeProvider') === '1' || url.searchParams.get('removeProvider') === 'true';
    const result = deps.modelOAuth.deleteAccount(accountId, removeProvider);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...result,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  if (sub === '/model/routing-log' && method === 'GET') {
    sendJson(res, 200, { ok: true, entries: deps.router.getRoutingLog() });
    return true;
  }

  if (sub === '/model/test' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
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

  if (sub === '/models/presets' && method === 'GET') {
    sendJson(res, 200, { ok: true, presets: FREE_MODEL_PRESETS });
    return true;
  }

  if (sub === '/model/providers/catalog' && method === 'GET') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const oauthInfo = deps.modelOAuth?.listCatalog() ?? { catalog: [], accounts: [] };
    const countsByOAuthId = new Map<string, number>();
    for (const acc of oauthInfo.accounts) {
      countsByOAuthId.set(acc.oauthProviderId, (countsByOAuthId.get(acc.oauthProviderId) ?? 0) + 1);
    }
    const subIconMap: Record<string, { iconKey: string; shortName: string; riskNotice?: string }> = {
      'openai-codex': { iconKey: 'openai', shortName: 'ChatGPT' },
      'anthropic-claude': { iconKey: 'claude', shortName: 'Claude', riskNotice: '有封号风险' },
      'google-gemini': { iconKey: 'geminicli', shortName: 'Gemini CLI' },
      'github-copilot': { iconKey: 'githubcopilot', shortName: 'Copilot' },
      cursor: { iconKey: 'cursor', shortName: 'Cursor' },
      'qwen-portal': { iconKey: 'qwen', shortName: 'Qwen' },
      'custom-oauth': { iconKey: 'custom-oauth', shortName: '自定义 OAuth' },
    };
    const subscriptions = oauthInfo.catalog.map((tpl) => {
      const meta = subIconMap[tpl.oauthProviderId] ?? { iconKey: tpl.oauthProviderId, shortName: tpl.displayName };
      return {
        ...tpl,
        iconKey: meta.iconKey,
        shortName: meta.shortName,
        ...(meta.riskNotice ? { riskNotice: meta.riskNotice } : {}),
        connectedCount: countsByOAuthId.get(tpl.oauthProviderId) ?? 0,
      };
    });

    const installedPlugins = pluginMgr.listInstalled();
    for (const inst of installedPlugins) {
      if (inst.enabled && inst.manifest.authType === 'oauth' && inst.manifest.oauth) {
        subscriptions.push({
          oauthProviderId: inst.manifest.id,
          displayName: inst.manifest.nameZh || inst.manifest.name,
          shortName: inst.manifest.nameZh || inst.manifest.name,
          iconKey: inst.manifest.iconKey || inst.manifest.id,
          flowType: inst.manifest.oauth.flowType,
          apiFormat: inst.manifest.apiFormat,
          defaultBaseUrl: inst.manifest.baseUrl,
          suggestedModels: inst.manifest.defaultModels,
          supportsManualPaste: true,
          supportsCustomEndpoints: true,
          supportsClientSecret: false,
          defaultScopes: inst.manifest.oauth.scopes ?? [],
          ...(inst.manifest.riskNotice ? { riskNotice: inst.manifest.riskNotice } : {}),
          connectedCount: countsByOAuthId.get(inst.manifest.id) ?? 0,
        });
      }
    }

    const magpieInstalledPlugins = deps.magpiePlugins ? deps.magpiePlugins.listInstalled() : [];
    const magpieMarketplace = deps.magpiePlugins ? await deps.magpiePlugins.listMarketplace() : [];
    if (deps.magpiePlugins) {
      for (const mpSub of deps.magpiePlugins.listInstalledSubscriptionProviders()) {
        subscriptions.push({
          ...mpSub,
          connectedCount: countsByOAuthId.get(mpSub.oauthProviderId) ?? 0,
        });
      }
    }

    sendJson(res, 200, {
      ok: true,
      subscriptions,
      commonProviders: COMMON_PROVIDER_CATALOG,
      installedPlugins,
      pluginMarketplace: pluginMgr.listMarketplace(),
      magpieInstalledPlugins,
      magpieMarketplace,
    });
    return true;
  }

  // ---- Native Magpie / OpenCode 1.x provider plugins ----
  if (sub === '/model/magpie-plugins' && method === 'GET') {
    if (!deps.magpiePlugins) {
      sendJson(res, 200, { ok: true, installed: [], marketplace: [] });
      return true;
    }
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const [marketplace] = await Promise.all([deps.magpiePlugins.listMarketplace({ refresh })]);
    sendJson(res, 200, {
      ok: true,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/magpie-plugins/install' && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const pkgSpec = typeof body.package === 'string' ? body.package.trim() : '';
    if (!pkgSpec) throw badRequest('package is required');
    const plugin = await deps.magpiePlugins.installPackage(pkgSpec);
    const marketplace = await deps.magpiePlugins.listMarketplace();
    deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ok: true,
      plugin,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/magpie-plugins/toggle' && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const pkgName = typeof body.package === 'string' ? body.package.trim() : '';
    if (!pkgName) throw badRequest('package is required');
    const plugin = deps.magpiePlugins.togglePlugin(pkgName, Boolean(body.enabled));
    const marketplace = await deps.magpiePlugins.listMarketplace();
    sendJson(res, 200, {
      ok: true,
      plugin,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/magpie-plugins/uninstall' && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const pkgName = typeof body.package === 'string' ? body.package.trim() : '';
    if (!pkgName) throw badRequest('package is required');
    const out = deps.magpiePlugins.uninstallPlugin(pkgName);
    const marketplace = await deps.magpiePlugins.listMarketplace();
    sendJson(res, 200, {
      ...out,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  const mpMethodsMatch = /^\/model\/magpie-plugins\/providers\/([^/]+)\/methods$/.exec(sub);
  if (mpMethodsMatch && method === 'GET') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const providerId = decodeURIComponent(mpMethodsMatch[1]!);
    const methods = await deps.magpiePlugins.getAuthMethods(providerId);
    sendJson(res, 200, { ok: true, providerId, methods });
    return true;
  }

  const mpAuthStartMatch = /^\/model\/magpie-plugins\/providers\/([^/]+)\/auth\/start$/.exec(sub);
  if (mpAuthStartMatch && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const providerId = decodeURIComponent(mpAuthStartMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const methodIndex = typeof body.methodIndex === 'number' && Number.isFinite(body.methodIndex) ? body.methodIndex : 0;
    const rawInputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
      ? (body.inputs as Record<string, unknown>)
      : {};
    const inputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawInputs)) {
      if (v !== undefined && v !== null) inputs[k] = String(v);
    }
    const result = await deps.magpiePlugins.startAuth(providerId, methodIndex, inputs);
    if (result.status === 'completed') deps.hotReloadConfig?.('models');
    sendJson(res, 200, result);
    return true;
  }

  const mpAuthSessCompleteMatch = /^\/model\/magpie-plugins\/auth\/sessions\/([^/]+)\/complete$/.exec(sub);
  if (mpAuthSessCompleteMatch && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const sessionId = decodeURIComponent(mpAuthSessCompleteMatch[1]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const result = await deps.magpiePlugins.completeAuth(sessionId, code);
    deps.hotReloadConfig?.('models');
    sendJson(res, 200, result);
    return true;
  }

  const mpAuthSessCancelMatch = /^\/model\/magpie-plugins\/auth\/sessions\/([^/]+)\/cancel$/.exec(sub);
  if (mpAuthSessCancelMatch && method === 'POST') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const sessionId = decodeURIComponent(mpAuthSessCancelMatch[1]!);
    sendJson(res, 200, deps.magpiePlugins.cancelAuthSession(sessionId));
    return true;
  }

  const mpAuthSessGetMatch = /^\/model\/magpie-plugins\/auth\/sessions\/([^/]+)$/.exec(sub);
  if (mpAuthSessGetMatch && method === 'GET') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const sessionId = decodeURIComponent(mpAuthSessGetMatch[1]!);
    sendJson(res, 200, deps.magpiePlugins.getAuthSession(sessionId));
    return true;
  }

  const mpToggleParamMatch = /^\/model\/magpie-plugins\/([^/]+)\/toggle$/.exec(sub);
  if (mpToggleParamMatch && (method === 'POST' || method === 'PUT')) {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const pkgName = decodeURIComponent(mpToggleParamMatch[1]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const plugin = deps.magpiePlugins.togglePlugin(pkgName, Boolean(body.enabled));
    sendJson(res, 200, { ok: true, plugin });
    return true;
  }

  const mpDelParamMatch = /^\/model\/magpie-plugins\/([^/]+)$/.exec(sub);
  if (mpDelParamMatch && method === 'DELETE') {
    if (!deps.magpiePlugins) throw badRequest('Magpie plugin host is unavailable');
    const pkgName = decodeURIComponent(mpDelParamMatch[1]!);
    const out = deps.magpiePlugins.uninstallPlugin(pkgName);
    const marketplace = await deps.magpiePlugins.listMarketplace();
    sendJson(res, 200, {
      ...out,
      installed: deps.magpiePlugins.listInstalled(),
      marketplace,
    });
    return true;
  }

  if (sub === '/model/provider-plugins' && method === 'GET') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    sendJson(res, 200, {
      ok: true,
      installed: pluginMgr.listInstalled(),
      marketplace: pluginMgr.listMarketplace(),
    });
    return true;
  }

  if (sub === '/model/provider-plugins/install' && method === 'POST') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db, deps.fetchImpl);
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    let plugin;
    if (typeof body.pluginId === 'string' && body.pluginId.trim() && !body.manifest) {
      plugin = pluginMgr.installFromMarketplace(body.pluginId.trim());
    } else if (typeof body.url === 'string' && body.url.trim()) {
      plugin = await pluginMgr.installFromUrl(body.url.trim());
    } else {
      const rawManifest = body.manifest ?? body;
      plugin = pluginMgr.installFromManifest(rawManifest, 'custom-json');
    }
    sendJson(res, 200, {
      ok: true,
      plugin,
      installed: pluginMgr.listInstalled(),
      marketplace: pluginMgr.listMarketplace(),
    });
    return true;
  }

  const provPlugToggleMatch = /^\/model\/provider-plugins\/([^/]+)\/toggle$/.exec(sub);
  if (provPlugToggleMatch && (method === 'POST' || method === 'PUT')) {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const pluginId = decodeURIComponent(provPlugToggleMatch[1]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const plugin = pluginMgr.toggle(pluginId, Boolean(body.enabled));
    sendJson(res, 200, { ok: true, plugin });
    return true;
  }

  const provPlugDelMatch = /^\/model\/provider-plugins\/([^/]+)$/.exec(sub);
  if (provPlugDelMatch && method === 'DELETE') {
    const pluginMgr = deps.providerPlugins ?? new ProviderPluginManager(deps.db);
    const pluginId = decodeURIComponent(provPlugDelMatch[1]!);
    const out = pluginMgr.uninstall(pluginId);
    sendJson(res, 200, {
      ...out,
      installed: pluginMgr.listInstalled(),
      marketplace: pluginMgr.listMarketplace(),
    });
    return true;
  }

  if (sub === '/models/quick-connect' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as QuickConnectBody & { autoSync?: boolean };
    const result = quickConnectPreset(deps.db, body);
    const reloaded = deps.hotReloadConfig?.('models');
    if (!reloaded) deps.router.reloadFromDb();
    let syncedModelsCount = 0;
    if (body.autoSync === true) {
      try {
        const sr = await Promise.race([
          deps.router.syncCatalog({ providerId: result.providerId, autoImportChatProfiles: false }),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), 5_000);
            t.unref?.();
          }),
        ]);
        if (sr && Array.isArray(sr.models)) syncedModelsCount = sr.models.length;
      } catch {
        // non-fatal
      }
    }
    sendJson(res, 200, {
      ...result,
      syncedCatalogs: deps.router.getSyncedCatalogV2(),
      ...(syncedModelsCount ? { syncedModelsCount } : {}),
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }


  return false;
}
