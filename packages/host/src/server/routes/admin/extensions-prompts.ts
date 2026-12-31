import { ConnectorsManager } from '../../../connectors/manager.js';
import { handleConnectorRoutes } from '../../../connectors/routes.js';
import { BUILTIN_PLUGIN_MAP } from '../../../plugins/catalog.js';
import { getPluginEngine } from '../../../plugins/engine.js';
import { PluginStateStore } from '../../../plugins/state-store.js';
import { badRequest, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { ADMIN_BUILTIN_PLUGIN_CATALOG, isMcpConnectorId } from './context.js';
import type { AdminRouteContext } from './context.js';

export async function handleAdminExtensionsPromptsRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  if (sub === '/plugins' && method === 'GET') {
    const rows = deps.db.db.prepare('SELECT * FROM plugins ORDER BY name ASC').all() as Record<string, unknown>[];
    const plugins = rows
      .filter((r) => String(r.id) !== 'cua-driver' && !isMcpConnectorId(deps, String(r.id)))
      .map((r) => {
        let manifest: Record<string, unknown> | null = null;
        if (typeof r.manifest_json === 'string' && r.manifest_json.trim() && r.manifest_json !== '{}') {
          try {
            manifest = JSON.parse(r.manifest_json) as Record<string, unknown>;
          } catch {
            manifest = null;
          }
        }
        const builtinFallback = BUILTIN_PLUGIN_MAP.get(String(r.id));
        if (builtinFallback && (!manifest || (builtinFallback.apiVersion && !manifest.apiVersion))) {
          manifest = builtinFallback as unknown as Record<string, unknown>;
        }
        let capabilities: string[] = [];
        try {
          capabilities = JSON.parse(String(r.capabilities_json ?? '[]')) as string[];
        } catch {
          capabilities = [];
        }
        return {
          id: String(r.id),
          name: String(r.name),
          description: String(r.description ?? ''),
          icon: String(r.icon ?? 'puzzle'),
          category: String(r.category ?? 'general'),
          version: String(r.version ?? '0.1.0'),
          removable: Boolean(r.removable ?? 1),
          enabled: Boolean(r.enabled),
          running: Boolean(r.running),
          hasUi: Boolean(r.has_ui),
          source: typeof r.source === 'string' ? r.source : 'marketplace',
          capabilities,
          ...(manifest ? { manifest } : {}),
        };
      });
    sendJson(res, 200, { ok: true, plugins });
    return true;
  }

  const pluginStateUsageMatch = /^\/plugins\/([^/]+)\/state\/usage$/.exec(sub);
  if (pluginStateUsageMatch && method === 'GET') {
    const pluginId = decodeURIComponent(pluginStateUsageMatch[1]!).trim();
    if (!pluginId) throw badRequest('plugin id is required');
    const ownerUserId = url.searchParams.get('userId')?.trim() || undefined;
    const usage = new PluginStateStore(deps.db).getUsage(pluginId, ownerUserId);
    sendJson(res, 200, { ok: true, usage });
    return true;
  }

  if (sub === '/plugins/marketplace' && method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const cat = (url.searchParams.get('category') ?? 'all').trim().toLowerCase();
    const installedRows = deps.db.db.prepare('SELECT * FROM plugins').all() as Record<string, unknown>[];
    const installedById = new Map(installedRows.map((r) => [String(r.id), r]));

    const items = ADMIN_BUILTIN_PLUGIN_CATALOG.filter((item) => {
      if (isMcpConnectorId(deps, item.id)) return false;
      if (cat && cat !== 'all' && item.category !== cat) return false;
      if (q) {
        const hay = `${item.id} ${item.name.en} ${item.name.zh} ${item.description.en} ${item.description.zh}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).map((item) => {
      const inst = installedById.get(item.id);
      return {
        ...item,
        installed: Boolean(inst),
        enabled: inst ? Boolean(inst.enabled) : false,
      };
    });

    sendJson(res, 200, {
      ok: true,
      items,
      categories: ['all', 'ui', 'productivity', 'development', 'automation', 'ai'],
    });
    return true;
  }

  if ((sub === '/plugins/install' || sub === '/plugins/custom') && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawManifest =
      body.manifest && typeof body.manifest === 'object' && !Array.isArray(body.manifest)
        ? (body.manifest as Record<string, unknown>)
        : body;
    const isCustom = sub === '/plugins/custom' || Boolean(body.manifest);
    const pluginId = String(rawManifest.id ?? body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('plugin id is required');
    if (isMcpConnectorId(deps, pluginId)) {
      throw badRequest('MCP connectors belong in Connectors & CUA, not Plugins Marketplace');
    }

    if (!isCustom && (BUILTIN_PLUGIN_MAP.has(pluginId) || pluginId === 'cua-driver')) {
      const config =
        body.config && typeof body.config === 'object' && !Array.isArray(body.config)
          ? (body.config as Record<string, unknown>)
          : undefined;
      const installed = getPluginEngine(deps.db, { bus: deps.bus }).installPlugin({ pluginId, config });
      sendJson(res, 200, { ok: true, id: installed.id, manifest: installed.manifest, plugin: installed });
      return true;
    }

    const catEntry = ADMIN_BUILTIN_PLUGIN_CATALOG.find((c) => c.id === pluginId);
    const normalizedManifest: Record<string, unknown> = {
      ...rawManifest,
      id: pluginId,
      ...(rawManifest.name === undefined && catEntry ? { name: catEntry.name } : {}),
      ...(rawManifest.description === undefined && catEntry ? { description: catEntry.description } : {}),
      ...(rawManifest.category === undefined && catEntry ? { category: catEntry.category } : {}),
      ...(rawManifest.icon === undefined && catEntry ? { icon: catEntry.icon } : {}),
    };
    const config =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : undefined;
    const engine = getPluginEngine(deps.db, { bus: deps.bus });
    const installed = engine.createCustomPlugin({
      manifest: normalizedManifest,
      config,
      enabled: body.enabled !== false,
      allowBuiltinId: isCustom && BUILTIN_PLUGIN_MAP.has(pluginId),
    });
    sendJson(res, 200, { ok: true, id: installed.id, manifest: installed.manifest, plugin: installed });
    return true;
  }

  if (sub === '/plugins/toggle' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId is required');
    const updated = getPluginEngine(deps.db, { bus: deps.bus }).togglePlugin(pluginId, Boolean(body.enabled));
    sendJson(res, 200, { ok: true, id: updated.id, enabled: updated.enabled, plugin: updated });
    return true;
  }

  if (sub === '/plugins/uninstall' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId is required');
    const result = getPluginEngine(deps.db, { bus: deps.bus }).uninstallPlugin(pluginId);
    sendJson(res, 200, { ok: true, id: pluginId, ...result });
    return true;
  }

  if (sub === '/connectors' || sub.startsWith('/connectors/')) {
    const connSub = sub.slice('/connectors'.length);
    const handled = await handleConnectorRoutes(req, res, url, connSub, deps.connectors, deps.cuaRelay, {
      oauth: deps.oauth,
      composio: deps.composio,
      bus: deps.bus,
      userId: auth.user.id,
      role: auth.user.role,
      origin: deps.origin,
    });
    if (handled) return true;
  }

  const agentPermMatch = /^\/agents\/([^/]+)\/tool-permissions$/.exec(sub);
  if (agentPermMatch) {
    const agentId = decodeURIComponent(agentPermMatch[1]!);
    deps.auth.assertAgentAccess(auth, agentId);
    if (method === 'GET') {
      sendJson(res, 200, deps.connectors.getBotToolPermissions(agentId));
      return true;
    }
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      sendJson(
        res,
        200,
        deps.connectors.setBotToolPermissions(
          agentId,
          body as Parameters<ConnectorsManager['setBotToolPermissions']>[1],
        ),
      );
      return true;
    }
  }

  if (sub === '/prompts' && method === 'GET') {
    if (!deps.kernel) throw new HttpError(503, 'kernel unavailable');
    const store = deps.kernel.prompts.settingsStore;
    sendJson(res, 200, { ok: true, locale: store.getLocale(), prompts: store.list() });
    return true;
  }

  if (sub === '/prompts/locale' && method === 'PUT') {
    if (!deps.kernel) throw new HttpError(503, 'kernel unavailable');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const raw = typeof body.locale === 'string' ? body.locale.trim().toLowerCase() : '';
    if (raw !== 'en' && raw !== 'zh') {
      throw badRequest('locale must be en or zh');
    }
    const store = deps.kernel.prompts.settingsStore;
    const saved = store.setLocale(raw);
    sendJson(res, 200, { ok: true, locale: saved.locale, prompts: store.list() });
    return true;
  }

  const adminPromptItemMatch = /^\/prompts\/([^/]+)$/.exec(sub);
  if (adminPromptItemMatch) {
    if (!deps.kernel) throw new HttpError(503, 'kernel unavailable');
    const idOrRole = decodeURIComponent(adminPromptItemMatch[1]!);
    const store = deps.kernel.prompts.settingsStore;
    if (method === 'GET') {
      const includePresets = url.searchParams.get('includePresets') === '1';
      sendJson(res, 200, { ok: true, ...store.get(idOrRole, { includePresets }) });
      return true;
    }
    if (method === 'PUT') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const saved = store.save(idOrRole, body);
      sendJson(res, 200, { ok: true, ...saved });
      return true;
    }
  }

  if (sub === '/auto-approve' && (method === 'GET' || method === 'PUT')) {
    if (method === 'GET') {
      const settings = deps.db.getHostSettings(auth.user.id);
      sendJson(res, 200, {
        ok: true,
        enabled: Boolean(settings.autoReviewInstructions?.isEnabled),
        allowInstructions: settings.autoReviewInstructions?.allowInstructions ?? [],
        blockInstructions: settings.autoReviewInstructions?.blockInstructions ?? [],
        rules: deps.connectors.listAutoApproveRules(),
        audit: deps.connectors.listAutoApproveAudit(undefined, 100),
      });
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const cur = deps.db.getHostSettings(auth.user.id);
    const nextAuto = {
      isEnabled: body.enabled !== undefined ? Boolean(body.enabled) : Boolean(cur.autoReviewInstructions?.isEnabled),
      allowInstructions: Array.isArray(body.allowInstructions)
        ? body.allowInstructions.map(String)
        : cur.autoReviewInstructions?.allowInstructions ?? [],
      blockInstructions: Array.isArray(body.blockInstructions)
        ? body.blockInstructions.map(String)
        : cur.autoReviewInstructions?.blockInstructions ?? [],
    };
    deps.db.setHostSettings(auth.user.id, 'admin', { autoReviewInstructions: nextAuto });
    sendJson(res, 200, {
      ok: true,
      enabled: nextAuto.isEnabled,
      allowInstructions: nextAuto.allowInstructions,
      blockInstructions: nextAuto.blockInstructions,
      rules: deps.connectors.listAutoApproveRules(),
    });
    return true;
  }

  if (sub === '/auto-approve/rules' && (method === 'GET' || method === 'POST')) {
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, rules: deps.connectors.listAutoApproveRules() });
      return true;
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const action = body.action === 'block' || body.action === 'ask' ? body.action : 'allow';
    const instruction = String(body.instruction ?? '').trim();
    if (!instruction) throw badRequest('instruction is required');
    if (body.priority !== undefined && (typeof body.priority !== 'number' || !Number.isFinite(body.priority))) {
      throw badRequest('priority must be a finite number');
    }
    const rule = deps.connectors.createAutoApproveRule({
      name: typeof body.name === 'string' && body.name.trim() ? body.name : `${action} rule`,
      enabled: body.enabled !== false,
      action,
      instruction,
      agentIds: Array.isArray(body.agentIds) ? body.agentIds.map(String) : undefined,
      toolNames: Array.isArray(body.toolNames) ? body.toolNames.map(String) : undefined,
      priority: typeof body.priority === 'number' ? body.priority : 0,
    });
    sendJson(res, 201, { ok: true, rule });
    return true;
  }

  const aaRuleMatch = /^\/auto-approve\/rules\/([^/]+)$/.exec(sub);
  if (aaRuleMatch) {
    const ruleId = decodeURIComponent(aaRuleMatch[1]!);
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const rule = deps.connectors.updateAutoApproveRule(
        ruleId,
        body as Parameters<ConnectorsManager['updateAutoApproveRule']>[1],
      );
      sendJson(res, 200, { ok: true, rule });
      return true;
    }
    if (method === 'DELETE') {
      const deleted = deps.connectors.deleteAutoApproveRule(ruleId);
      if (!deleted) throw notFound(`rule not found: ${ruleId}`);
      sendJson(res, 200, { ok: true, id: ruleId });
      return true;
    }
  }

  if (sub === '/auto-approve/audit' && method === 'GET') {
    const agentId = url.searchParams.get('agentId') ?? undefined;
    const limit = Number(url.searchParams.get('limit') ?? '100') || 100;
    sendJson(res, 200, { ok: true, entries: deps.connectors.listAutoApproveAudit(agentId, limit) });
    return true;
  }


  return false;
}
