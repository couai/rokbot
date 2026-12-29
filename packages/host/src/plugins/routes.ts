import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound, readJson, sendJson, unauthorized } from '../util/http.js';
import { getPluginEngine, redactPluginConfig } from './engine.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  fetchAgyHealth,
  listAgyMachines,
  resolveAgyTarget,
  type AgyRuntimeContext,
} from './agy-remote.js';
import { listAgyProjects } from './agy-remote-client.js';
import {
  CODING_WORKBENCH_MOUNT_PREFIX,
  CODING_WORKBENCH_PLUGIN_ID,
  fetchWorkbenchHealth,
  listWorkbenchProxyMachines,
  type CodingWorkbenchRuntimeContext,
} from './coding-workbench-remote.js';
import { readInstalledPluginStaticAsset, validateRegistryUrl, type RemotePluginBundle } from './hot-plug.js';

export interface PluginRouteDeps {
  db: HostDatabase;
  bus: EventBus;
  cuaRelay: CuaRelay;
  auth?: AuthService;
  agyRuntime?: AgyRuntimeContext;
  workbenchRuntime?: CodingWorkbenchRuntimeContext;
}

function assertAdmin(auth: AuthContext): void {
  if (auth.user.role !== 'admin') {
    throw forbidden('admin role required');
  }
}

function sendSandboxedHtml(res: ServerResponse, html: string, csp: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

export async function handlePluginRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext | null,
  deps: PluginRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;
  const engine = getPluginEngine(deps.db, { bus: deps.bus });

  /* ---------------------- /plugin-ui/:pluginId/ ---------------------- */
  const pluginUiMatch = /^\/plugin-ui\/([^/]+)\/?$/.exec(pathname);
  if (pluginUiMatch && method === 'GET') {
    const pluginId = decodeURIComponent(pluginUiMatch[1]!);
    const ticket = url.searchParams.get('ticket');
    const ticketOk = engine.verifyUiTicket(pluginId, ticket);
    if (!ticketOk && !auth) {
      throw unauthorized('valid plugin UI ticket or authentication required');
    }
    if (pluginId === AGY_REMOTE_PLUGIN_ID) {
      res.writeHead(302, { Location: `${AGY_REMOTE_MOUNT_PREFIX}/${url.search}`, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    if (pluginId === CODING_WORKBENCH_PLUGIN_ID) {
      res.writeHead(302, { Location: `${CODING_WORKBENCH_MOUNT_PREFIX}/${url.search}`, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
    const diskEntry = await readInstalledPluginStaticAsset({
      dataDir: deps.db.dataDir,
      pluginId,
      requestedPath: '/',
    });
    if (diskEntry) {
      res.writeHead(200, {
        'Content-Type': diskEntry.contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'",
      });
      res.end(diskEntry.data);
      return true;
    }
    const { html, csp } = engine.renderPluginUiHtml(pluginId, theme);
    sendSandboxedHtml(res, html, csp);
    return true;
  }

  /* ---------------------- /plugin-ui/:pluginId/:assetPath ---------------------- */
  const pluginAssetMatch = /^\/plugin-ui\/([^/]+)\/(.+)$/.exec(pathname);
  if (pluginAssetMatch && method === 'GET') {
    const pluginId = decodeURIComponent(pluginAssetMatch[1]!);
    const assetPath = decodeURIComponent(pluginAssetMatch[2]!);
    const ticket = url.searchParams.get('ticket');
    const ticketOk = engine.verifyUiTicket(pluginId, ticket);
    if (!ticketOk && !auth) {
      throw unauthorized('valid plugin UI ticket or authentication required');
    }
    const asset = await readInstalledPluginStaticAsset({
      dataDir: deps.db.dataDir,
      pluginId,
      requestedPath: assetPath,
    });
    if (!asset) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Asset not found' }));
      return true;
    }
    const assetHeaders: Record<string, string> = {
      'Content-Type': asset.contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    const lowerCt = asset.contentType.toLowerCase();
    if (lowerCt.includes('html') || lowerCt.includes('xhtml')) {
      assetHeaders['Content-Security-Policy'] =
        "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'";
    } else if (lowerCt.includes('svg')) {
      assetHeaders['Content-Security-Policy'] = "sandbox; default-src 'none'";
    } else if (lowerCt.includes('xml')) {
      assetHeaders['Content-Security-Policy'] = "sandbox; default-src 'none'";
    }
    res.writeHead(200, assetHeaders);
    res.end(asset.data);
    return true;
  }

  if (pathname !== '/local/plugins' && !pathname.startsWith('/local/plugins/')) {
    return false;
  }

  if (!auth) {
    throw unauthorized('authentication required');
  }

  /* ---------------------- /local/plugins ---------------------- */
  if (pathname === '/local/plugins' && method === 'GET') {
    const isAdmin = auth.user.role === 'admin';
    const plugins = engine
      .listInstalled()
      .filter((p) => p.id !== 'cua-driver')
      .map((p) => (isAdmin ? p : { ...p, config: redactPluginConfig(p.config) }));
    const machines = [
      ...(isAdmin
        ? [{ machineId: 'local', hostname: 'host-native', platform: process.platform, connected: true, plugins }]
        : []),
      ...deps.cuaRelay.listComputersWithHost(auth.user.id, auth.user.role).map((comp) => ({
        machineId: comp.id,
        hostname: comp.hostname ?? comp.label,
        label: comp.label,
        platform: comp.platform,
        connected: comp.connected,
        cuaEnabled: comp.cuaEnabled,
        cuaReady: comp.cuaReady,
        plugins,
      })),
    ];
    sendJson(res, 200, { ok: true, machines });
    return true;
  }

  if (pathname === '/local/plugins/events' && method === 'GET') {
    deps.bus.subscribeSimpleStream('plugins', res, auth.user.id);
    return true;
  }

  /* ---------------------- /local/plugins/coding-workbench/* ---------------------- */
  if (pathname === '/local/plugins/coding-workbench/machines' && method === 'GET') {
    const machines = await listWorkbenchProxyMachines(deps.workbenchRuntime, auth.user.id, auth.user.role);
    sendJson(res, 200, { ok: true, machines });
    return true;
  }

  if (pathname === '/local/plugins/coding-workbench/proxy-machines' && method === 'GET') {
    const machines = await listWorkbenchProxyMachines(deps.workbenchRuntime, auth.user.id, auth.user.role);
    sendJson(res, 200, { ok: true, machines });
    return true;
  }

  if (pathname === '/local/plugins/coding-workbench/overview' && method === 'GET') {
    const isAdmin = auth.user.role === 'admin';
    const plugin = engine.getInstalled(CODING_WORKBENCH_PLUGIN_ID);
    const config = plugin?.config ?? {};
    const health = await fetchWorkbenchHealth(config, deps.workbenchRuntime, auth.user.id, undefined, auth.user.role);
    const trig = engine.getTriggerEngine();
    sendJson(res, 200, {
      ok: true,
      enabled: plugin?.enabled ?? false,
      config: isAdmin ? config : redactPluginConfig(config),
      health,
      triggers: trig ? trig.listTriggers({ pluginId: CODING_WORKBENCH_PLUGIN_ID, userId: auth.user.id, role: auth.user.role }) : [],
      history: trig ? trig.getHistory({ pluginId: CODING_WORKBENCH_PLUGIN_ID, userId: auth.user.id, role: auth.user.role, limit: 20 }) : [],
      bots: trig ? trig.listAvailableBots(auth.user.id, auth.user.role) : [],
    });
    return true;
  }

  if (pathname === '/local/plugins/agy-remote/machines' && method === 'GET') {
    const machines = await listAgyMachines(deps.agyRuntime, auth.user.id, auth.user.role);
    sendJson(res, 200, { ok: true, machines });
    return true;
  }

  if (pathname === '/local/plugins/agy-remote/overview' && method === 'GET') {
    const isAdmin = auth.user.role === 'admin';
    const plugin = engine.getInstalled(AGY_REMOTE_PLUGIN_ID);
    const config = plugin?.config ?? {};
    const health = await fetchAgyHealth(config, deps.agyRuntime, auth.user.id, undefined, auth.user.role);
    let projects: unknown[] = [];
    if (health.online && health.hubOnline) {
      const target = await resolveAgyTarget(config, deps.agyRuntime, auth.user.id, undefined, {
        preferDirectHttp: true,
        userRole: auth.user.role,
      });
      if (target?.kind === 'http') {
        projects = await listAgyProjects(target.url, { mountPrefix: AGY_REMOTE_MOUNT_PREFIX }).catch(() => []);
      }
    }
    const trig = engine.getTriggerEngine();
    sendJson(res, 200, {
      ok: true,
      enabled: plugin?.enabled ?? false,
      config: isAdmin ? config : redactPluginConfig(config),
      health,
      projects,
      triggers: trig ? trig.listTriggers({ pluginId: AGY_REMOTE_PLUGIN_ID, userId: auth.user.id, role: auth.user.role }) : [],
      history: trig ? trig.getHistory({ pluginId: AGY_REMOTE_PLUGIN_ID, userId: auth.user.id, role: auth.user.role, limit: 20 }) : [],
      bots: trig ? trig.listAvailableBots(auth.user.id, auth.user.role) : [],
    });
    return true;
  }

  /* ---------------------- Generic /local/plugins/triggers ---------------------- */
  if (
    pathname === '/local/plugins/triggers' ||
    pathname === '/local/plugins/agy-remote/triggers' ||
    pathname === '/local/plugins/coding-workbench/triggers'
  ) {
    const trig = engine.getTriggerEngine();
    if (!trig) throw badRequest('plugin trigger engine unavailable');
    const scopedPlugin = pathname.includes('/agy-remote/')
      ? AGY_REMOTE_PLUGIN_ID
      : pathname.includes('/coding-workbench/')
        ? CODING_WORKBENCH_PLUGIN_ID
        : (url.searchParams.get('pluginId') || undefined);
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        triggers: trig.listTriggers({ pluginId: scopedPlugin, userId: auth.user.id, role: auth.user.role }),
        history: trig.getHistory({ pluginId: scopedPlugin, userId: auth.user.id, role: auth.user.role, limit: 50 }),
        bots: trig.listAvailableBots(auth.user.id, auth.user.role),
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const trigger = trig.createTrigger(
        {
          ...body,
          ...(scopedPlugin ? { pluginId: scopedPlugin } : {}),
        },
        { userId: auth.user.id, role: auth.user.role },
      );
      sendJson(res, 201, { ok: true, trigger });
      return true;
    }
  }

  const trgTestMatch = /^\/local\/plugins\/(?:(?:agy-remote|coding-workbench)\/)?triggers\/([A-Za-z0-9_-]{1,128})\/test$/.exec(pathname);
  if (trgTestMatch && method === 'POST') {
    const trig = engine.getTriggerEngine();
    if (!trig) throw badRequest('plugin trigger engine unavailable');
    const out = await trig.testTrigger(trgTestMatch[1]!, { userId: auth.user.id, role: auth.user.role });
    sendJson(res, 200, out);
    return true;
  }

  const trgItemMatch = /^\/local\/plugins\/(?:(?:agy-remote|coding-workbench)\/)?triggers\/([A-Za-z0-9_-]{1,128})$/.exec(pathname);
  if (trgItemMatch) {
    const trig = engine.getTriggerEngine();
    if (!trig) throw badRequest('plugin trigger engine unavailable');
    const id = trgItemMatch[1]!;
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const trigger = trig.updateTrigger(id, body, { userId: auth.user.id, role: auth.user.role });
      sendJson(res, 200, { ok: true, trigger });
      return true;
    }
    if (method === 'DELETE') {
      const out = trig.deleteTrigger(id, { userId: auth.user.id, role: auth.user.role });
      sendJson(res, 200, out);
      return true;
    }
  }

  if (pathname === '/local/plugins/runtime' && method === 'GET') {
    const rawAgentId = url.searchParams.get('agentId')?.trim();
    const agentId =
      rawAgentId ||
      (deps.db.db
        .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
        .get(auth.user.id) as { id?: string } | undefined)?.id ||
      '';
    if (rawAgentId) {
      if (deps.auth) {
        deps.auth.assertAgentAccess(auth, rawAgentId);
      } else {
        const ag = deps.db.getAgentRecord(rawAgentId);
        if (!ag || ag.ownerUserId !== auth.user.id) {
          throw forbidden('access denied to target agent');
        }
      }
    }
    const runtime = engine.buildRuntime(agentId);
    const isAdmin = auth.user.role === 'admin';
    sendJson(res, 200, {
      ...runtime,
      plugins: isAdmin
        ? runtime.plugins
        : runtime.plugins.map((p) => ({ ...p, config: redactPluginConfig(p.config) })),
    });
    return true;
  }

  if (pathname === '/local/plugins/marketplace' && method === 'GET') {
    const isAdmin = auth.user.role === 'admin';
    const q = url.searchParams.get('q') ?? '';
    const cat = url.searchParams.get('category') ?? 'all';
    const result = await engine.listMarketplaceWithRemote(q, cat);
    const items = isAdmin
      ? result.items
      : result.items.map((item) => ({ ...item, config: redactPluginConfig(item.config) }));
    sendJson(res, 200, { ok: true, ...result, items });
    return true;
  }

  if (pathname === '/local/plugins/marketplace/install' || pathname === '/local/plugins/marketplace/upgrade') {
    if (method !== 'POST') return false;
    assertAdmin(auth);
    const isUpgrade = pathname.endsWith('/upgrade');
    const body = (await readJson(req, 3 * 1024 * 1024)) as Record<string, unknown>;
    const plugin = await engine.installRemoteOrBundlePlugin({
      pluginId: typeof body.pluginId === 'string' ? body.pluginId : undefined,
      manifest: body.manifest,
      bundle:
        body.bundle && typeof body.bundle === 'object' && !Array.isArray(body.bundle)
          ? (body.bundle as RemotePluginBundle)
          : undefined,
      registryUrl: typeof body.registryUrl === 'string' ? body.registryUrl : undefined,
      config: body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : undefined,
      machineId: typeof body.machineId === 'string' ? body.machineId : undefined,
      allowBuiltinOverride: isUpgrade ? true : body.allowBuiltinOverride !== false,
    });
    sendJson(res, 200, { ok: true, id: plugin.id, plugin });
    return true;
  }

  if (pathname === '/local/plugins/marketplace/reload' && method === 'POST') {
    assertAdmin(auth);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const pluginId = typeof body.pluginId === 'string' && body.pluginId.trim() ? body.pluginId.trim() : undefined;
    const resData = await engine.reloadPlugin(pluginId);
    sendJson(res, 200, resData);
    return true;
  }

  if (pathname === '/local/plugins/custom' && method === 'POST') {
    assertAdmin(auth);
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawManifest = body.manifest && typeof body.manifest === 'object' ? body.manifest : body;
    const config =
      body.manifest && body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : undefined;
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
    const plugin = engine.createCustomPlugin({ manifest: rawManifest, config, enabled });
    sendJson(res, 200, { ok: true, id: plugin.id, plugin });
    return true;
  }

  if (pathname === '/local/plugins/marketplace/uninstall' && method === 'POST') {
    assertAdmin(auth);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId required');
    const out = engine.uninstallPlugin(pluginId);
    sendJson(res, 200, { ok: true, id: pluginId, ...out });
    return true;
  }

  if (pathname === '/local/plugins/marketplace/toggle' && method === 'POST') {
    assertAdmin(auth);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    if (!pluginId) throw badRequest('pluginId required');
    if (pluginId === 'cua-driver') {
      const enabled = deps.cuaRelay.setComputerControlEnabled(Boolean(body.enabled));
      res.setHeader('X-RokBot-Deprecated', 'Use PATCH /local/computers/cua/settings');
      sendJson(res, 200, { ok: true, id: 'cua-driver', enabled });
      return true;
    }
    const plugin = engine.togglePlugin(pluginId, Boolean(body.enabled));
    sendJson(res, 200, { ok: true, id: plugin.id, enabled: plugin.enabled, plugin });
    return true;
  }

  if (pathname === '/local/plugins/marketplace/registries' && (method === 'GET' || method === 'POST')) {
    const regs = deps.db.getJsonScope<unknown[]>('plugin_registries', []);
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, registries: regs });
      return true;
    }
    assertAdmin(auth);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawUrl = String(body.url ?? '').trim();
    if (!rawUrl) throw badRequest('registry url required');
    let regUrl: string;
    try {
      regUrl = validateRegistryUrl(rawUrl);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'Invalid registry URL');
    }
    const existing = regs as Array<{ url?: string; name?: string }>;
    const next = existing.some((r) => r?.url === regUrl)
      ? existing
      : [...existing, { url: regUrl, name: String(body.name ?? new URL(regUrl).hostname) }];
    deps.db.setJsonScope('plugin_registries', next);
    sendJson(res, 200, { ok: true, registries: next });
    return true;
  }

  if (pathname === '/local/plugins/marketplace/registries/remove' && method === 'POST') {
    assertAdmin(auth);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const regs = deps.db.getJsonScope<{ url: string }[]>('plugin_registries', []);
    const next = regs.filter((r) => r.url !== body.url);
    deps.db.setJsonScope('plugin_registries', next);
    sendJson(res, 200, { ok: true, registries: next });
    return true;
  }

  if (pathname === '/local/plugins/ui-ticket' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const pluginId = String(body.pluginId ?? '').trim();
    const ticketRes = engine.issueUiTicket(pluginId, auth.user.id);
    sendJson(res, 200, { ok: true, ...ticketRes });
    return true;
  }

  /* ---------------------- /local/plugins/:id/config ---------------------- */
  const configMatch = /^\/local\/plugins\/([^/]+)\/config$/.exec(pathname);
  if (configMatch && (method === 'PATCH' || method === 'PUT')) {
    assertAdmin(auth);
    const pluginId = decodeURIComponent(configMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const patch =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : body;
    const plugin = engine.updateConfig(pluginId, patch);
    sendJson(res, 200, { ok: true, id: plugin.id, config: plugin.config, plugin });
    return true;
  }

  /* ---------------------- /local/plugins/:id/action ---------------------- */
  const actionMatch = /^\/local\/plugins\/([^/]+)\/action$/.exec(pathname);
  if (actionMatch && method === 'POST') {
    const pluginId = decodeURIComponent(actionMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const reqAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (pluginId === 'markdown-exporter' && !reqAgentId) {
      throw badRequest('agentId is required for markdown-exporter');
    }
    if (reqAgentId) {
      if (deps.auth) {
        deps.auth.assertAgentAccess(auth, reqAgentId);
      } else {
        const ag = deps.db.getAgentRecord(reqAgentId);
        if (!ag || ag.ownerUserId !== auth.user.id) {
          throw forbidden('access denied to target agent');
        }
      }
    }
    const result = await engine.executeAction(pluginId, {
      actionId: typeof body.actionId === 'string' ? body.actionId : undefined,
      slotId: typeof body.slotId === 'string' ? body.slotId : undefined,
      agentId: reqAgentId,
      userId: auth.user.id,
      payload:
        body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  /* ---------------------- /local/plugins/:id/ui ---------------------- */
  const localUiMatch = /^\/local\/plugins\/([^/]+)\/ui$/.exec(pathname);
  if (localUiMatch && method === 'GET') {
    const pluginId = decodeURIComponent(localUiMatch[1]!);
    const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
    const diskEntry = await readInstalledPluginStaticAsset({
      dataDir: deps.db.dataDir,
      pluginId,
      requestedPath: '/',
    });
    if (diskEntry) {
      res.writeHead(200, {
        'Content-Type': diskEntry.contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'",
      });
      res.end(diskEntry.data);
      return true;
    }
    const { html, csp } = engine.renderPluginUiHtml(pluginId, theme);
    sendSandboxedHtml(res, html, csp);
    return true;
  }

  /* ---------------------- /local/plugins/:machineId/:pluginId/command ---------------------- */
  const pluginCmdMatch = /^\/local\/plugins\/([^/]+)\/([^/]+)\/command$/.exec(pathname);
  if (pluginCmdMatch && method === 'POST') {
    const machineId = decodeURIComponent(pluginCmdMatch[1]!);
    const pluginId = decodeURIComponent(pluginCmdMatch[2]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const command = String(body.command ?? '');
    if (command.length < 1 || command.length > 160) throw badRequest('command must be 1..160 chars');
    if (pluginId === 'cua-driver') {
      res.setHeader('X-RokBot-Deprecated', 'Use POST /local/computers/:id/cua');
      const comp = deps.cuaRelay.getComputer(machineId);
      if (!comp) throw notFound(`computer not found: ${machineId}`);
      if (!comp.userId || comp.userId !== auth.user.id) {
        if (auth.user.role !== 'admin' || (comp.userId && comp.userId !== auth.user.id)) {
          throw forbidden('access denied to computer');
        }
      }
      const cmdArgs = body.args && typeof body.args === 'object' ? (body.args as Record<string, unknown>) : {};
      const action = command.startsWith('cua_') ? command.slice(4) : command;
      const result = await deps.cuaRelay.dispatchCommand(
        machineId,
        action,
        cmdArgs,
        typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000,
        { userId: auth.user.id, role: auth.user.role },
      );
      sendJson(res, 200, {
        ok: result.ok,
        data: { machineId, pluginId, command, result },
      });
      return true;
    }
    const installed = engine.getInstalled(pluginId);
    if (installed && installed.enabled) {
      const reqAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
      if (pluginId === 'markdown-exporter' && !reqAgentId) {
        throw badRequest('agentId is required for markdown-exporter');
      }
      if (reqAgentId) {
        if (deps.auth) {
          deps.auth.assertAgentAccess(auth, reqAgentId);
        } else {
          const ag = deps.db.getAgentRecord(reqAgentId);
          if (!ag || ag.ownerUserId !== auth.user.id) {
            throw forbidden('access denied to target agent');
          }
        }
      }
      const result = await engine.executeAction(pluginId, {
        actionId: command,
        agentId: reqAgentId,
        userId: auth.user.id,
        payload: {
          ...(body.args && typeof body.args === 'object' ? (body.args as Record<string, unknown>) : {}),
          ...(machineId && machineId !== 'local' ? { machineId } : {}),
        },
      });
      sendJson(res, 200, { ok: result.ok, data: { machineId, pluginId, command, result } });
      return true;
    }
    sendJson(res, 200, { ok: true, data: { machineId, pluginId, command, result: null } });
    return true;
  }

  return false;
}
