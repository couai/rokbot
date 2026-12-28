import { ConnectorsManager } from '../../../connectors/manager.js';
import { handleConnectorRoutes } from '../../../connectors/routes.js';
import { badRequest, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import { ADMIN_BUILTIN_PLUGIN_CATALOG, getPluginTableColumns, isMcpConnectorId, sanitizePluginHtml } from './context.js';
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

    const catEntry = ADMIN_BUILTIN_PLUGIN_CATALOG.find((c) => c.id === pluginId);
    const nameObj = rawManifest.name && typeof rawManifest.name === 'object' ? (rawManifest.name as Record<string, unknown>) : null;
    const descObj =
      rawManifest.description && typeof rawManifest.description === 'object'
        ? (rawManifest.description as Record<string, unknown>)
        : null;
    const pluginName =
      typeof rawManifest.name === 'string'
        ? rawManifest.name.trim()
        : nameObj
          ? String(nameObj.zh ?? nameObj.en ?? pluginId)
          : catEntry
            ? catEntry.name.zh
            : pluginId;
    const pluginDesc =
      typeof rawManifest.description === 'string'
        ? rawManifest.description.trim()
        : descObj
          ? String(descObj.zh ?? descObj.en ?? '')
          : catEntry
            ? catEntry.description.zh
            : 'Custom RokBot plugin';
    const version = typeof rawManifest.version === 'string' && rawManifest.version.trim() ? rawManifest.version.trim() : '1.0.0';
    const category =
      typeof rawManifest.category === 'string' && rawManifest.category.trim()
        ? rawManifest.category.trim()
        : catEntry?.category ?? 'ui';
    const icon = typeof rawManifest.icon === 'string' && rawManifest.icon.trim() ? rawManifest.icon.trim() : catEntry?.icon ?? 'puzzle';

    const sanitizedManifest: Record<string, unknown> = { ...rawManifest, id: pluginId };
    if (sanitizedManifest.ui && typeof sanitizedManifest.ui === 'object' && !Array.isArray(sanitizedManifest.ui)) {
      const uiObj = { ...(sanitizedManifest.ui as Record<string, unknown>) };
      if (typeof uiObj.panelHtml === 'string') {
        uiObj.panelHtml = sanitizePluginHtml(uiObj.panelHtml);
      }
      sanitizedManifest.ui = uiObj;
    }

    const uiRaw = sanitizedManifest.ui as Record<string, unknown> | undefined;
    const hasUi = Boolean(uiRaw && (uiRaw.slots || uiRaw.themeTokens || uiRaw.panelHtml));
    const caps: string[] = [];
    if (uiRaw?.slots && Array.isArray(uiRaw.slots)) caps.push('ui-slots');
    if (uiRaw?.themeTokens) caps.push('theme-tokens');
    if (Array.isArray(sanitizedManifest.tools) && sanitizedManifest.tools.length > 0) caps.push('tools');
    if (Array.isArray(sanitizedManifest.slashCommands) && sanitizedManifest.slashCommands.length > 0) {
      caps.push('slash-commands');
    }

    const now = Date.now();
    const cols = getPluginTableColumns(deps);
    if (cols.has('manifest_json') && cols.has('source')) {
      deps.db.db
        .prepare(
          `INSERT INTO plugins (id, machine_id, name, description, icon, category, version, removable, enabled, available, running, has_ui, ui_json, capabilities_json, manifest_json, source, created_at_ms, updated_at_ms)
           VALUES (?, 'local', ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             description = excluded.description,
             category = excluded.category,
             version = excluded.version,
             enabled = 1,
             has_ui = excluded.has_ui,
             ui_json = excluded.ui_json,
             capabilities_json = excluded.capabilities_json,
             manifest_json = excluded.manifest_json,
             source = excluded.source,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          pluginId,
          pluginName,
          pluginDesc,
          icon,
          category,
          version,
          hasUi ? 1 : 0,
          uiRaw ? JSON.stringify(uiRaw) : null,
          JSON.stringify(caps),
          JSON.stringify(sanitizedManifest),
          isCustom ? 'custom' : 'marketplace',
          now,
          now,
        );
    } else {
      deps.db.db
        .prepare(
          `INSERT INTO plugins (id, machine_id, name, description, icon, category, version, removable, enabled, available, running, has_ui, ui_json, capabilities_json, created_at_ms)
           VALUES (?, 'local', ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             description = excluded.description,
             category = excluded.category,
             version = excluded.version,
             enabled = 1,
             has_ui = excluded.has_ui,
             ui_json = excluded.ui_json,
             capabilities_json = excluded.capabilities_json`,
        )
        .run(
          pluginId,
          pluginName,
          pluginDesc,
          icon,
          category,
          version,
          hasUi ? 1 : 0,
          uiRaw ? JSON.stringify(uiRaw) : null,
          JSON.stringify(caps),
          now,
        );
    }

    deps.bus.publishPluginEvent({ ok: true, installed: pluginId });
    sendJson(res, 200, { ok: true, id: pluginId, manifest: sanitizedManifest });
    return true;
  }

  if (sub === '/plugins/toggle' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId is required');
    const enabled = body.enabled ? 1 : 0;
    const upd = deps.db.db.prepare('UPDATE plugins SET enabled = ? WHERE id = ?').run(enabled, pluginId);
    if (upd.changes === 0) throw notFound(`plugin not found: ${pluginId}`);
    deps.bus.publishPluginEvent({ ok: true, toggled: pluginId, enabled: Boolean(enabled) });
    sendJson(res, 200, { ok: true, id: pluginId, enabled: Boolean(enabled) });
    return true;
  }

  if (sub === '/plugins/uninstall' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId is required');
    deps.db.db.prepare('DELETE FROM plugins WHERE id = ? AND removable = 1').run(pluginId);
    deps.bus.publishPluginEvent({ ok: true, uninstalled: pluginId });
    sendJson(res, 200, { ok: true, id: pluginId });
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
