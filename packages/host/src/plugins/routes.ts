import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, isHttpsRequest, notFound, readJson, safeDecodeUriComponent, sendJson, unauthorized } from '../util/http.js';
import { getPluginEngine, redactPluginConfig } from './engine.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  fetchAgyHealth,
  listAgyMachines,
  resolveAgyTarget,
  type AgyRuntimeContext,
} from './agy-remote.js';
import { createTargetRpc } from './agy-remote/target-rpc.js';
import { listAgyProjectsWithRpc } from './agy-remote-client.js';
import {
  CODING_WORKBENCH_MOUNT_PREFIX,
  CODING_WORKBENCH_PLUGIN_ID,
  fetchWorkbenchHealth,
  listWorkbenchProxyMachines,
  type CodingWorkbenchRuntimeContext,
} from './coding-workbench-remote.js';
import {
  cancelPluginSchedule,
  insertPluginSchedule,
  listPluginSchedules,
} from '../kernel/scheduler/automations.js';
import { ensurePluginScheduleTrigger } from './declarative-schedule.js';
import { readInstalledPluginStaticAsset, validateRegistryUrl, type RemotePluginBundle } from './hot-plug.js';
import { rewritePluginUiHtmlWithTicket } from './ui-html-rewrite.js';
import type { PluginStateScope } from './state-store.js';
import {
  canPluginReadSchedules,
  canPluginReadState,
  canPluginWriteSchedules,
  canPluginWriteState,
} from './types.js';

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

function resolveAuthorizedPluginAgentId(
  deps: PluginRouteDeps,
  auth: AuthContext,
  rawAgentId: string | undefined,
): string | undefined {
  if (rawAgentId) {
    if (deps.auth) {
      deps.auth.assertAgentAccess(auth, rawAgentId);
    } else {
      const ag = deps.db.getAgentRecord(rawAgentId);
      if (!ag || ag.ownerUserId !== auth.user.id) {
        throw forbidden('access denied to target agent');
      }
    }
    return rawAgentId;
  }
  const ownFirst = deps.db.db
    .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
    .get(auth.user.id) as { id?: string } | undefined;
  return ownFirst?.id || undefined;
}

function buildDiskPluginHtmlCsp(pluginId: string, url: URL, req: IncomingMessage): string {
  const encodedPluginId = encodeURIComponent(pluginId);
  const proto = isHttpsRequest(req) ? 'https:' : url.protocol === 'https:' ? 'https:' : 'http:';
  const host = /^[a-z0-9.\[\]:-]+$/i.test(url.host) ? url.host : '';
  const scopedAssetOrigin = host ? `${proto}//${host}/plugin-ui/${encodedPluginId}/` : '';
  const assetSources = scopedAssetOrigin ? `'self' ${scopedAssetOrigin}` : `'self'`;
  return (
    `sandbox allow-scripts allow-forms; default-src 'none'; script-src ${assetSources}; ` +
    `style-src ${assetSources} 'unsafe-inline'; img-src ${assetSources} data: blob:; ` +
    `font-src ${assetSources} data:; connect-src 'none'; object-src 'none'; ` +
    `base-uri 'none'; form-action 'none'; frame-ancestors 'self'`
  );
}

function maybeRewritePluginHtml(
  data: Buffer,
  contentType: string,
  pluginId: string,
  ticket: string | null,
  auth: AuthContext | null,
  engine: ReturnType<typeof getPluginEngine>,
  baseDir?: string,
): string | Buffer {
  const lower = contentType.toLowerCase();
  if (!lower.includes('html') && !lower.includes('xhtml')) return data;
  let effectiveTicket = ticket;
  if (!effectiveTicket) {
    if (!auth) return data;
    try {
      effectiveTicket = engine.issueUiTicket(pluginId, auth.user.id).ticket;
    } catch {
      return data;
    }
  }
  return rewritePluginUiHtmlWithTicket(data.toString('utf8'), pluginId, effectiveTicket, { baseDir });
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
    const pluginId = safeDecodeUriComponent(pluginUiMatch[1]!);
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
    const installedPlugin = engine.getInstalled(pluginId);
    if (!installedPlugin || !installedPlugin.enabled) {
      throw notFound(`plugin not found or disabled: ${pluginId}`);
    }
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
        'Content-Security-Policy': buildDiskPluginHtmlCsp(pluginId, url, req),
      });
      // Sandboxed iframes (opaque origin) can't authenticate relative asset requests (./app.js),
      // so hand them a ticket-bearing copy of the HTML.
      res.end(maybeRewritePluginHtml(diskEntry.data, diskEntry.contentType, pluginId, ticketOk ? ticket : null, auth, engine));
      return true;
    }
    const { html, csp } = engine.renderPluginUiHtml(pluginId, theme);
    sendSandboxedHtml(res, html, csp);
    return true;
  }

  /* ---------------------- /plugin-ui/:pluginId/:assetPath ---------------------- */
  const pluginAssetMatch = /^\/plugin-ui\/([^/]+)\/(.+)$/.exec(pathname);
  if (pluginAssetMatch && method === 'GET') {
    const pluginId = safeDecodeUriComponent(pluginAssetMatch[1]!);
    const assetPath = safeDecodeUriComponent(pluginAssetMatch[2]!);
    const ticket = url.searchParams.get('ticket');
    const ticketOk = engine.verifyUiTicket(pluginId, ticket);
    if (!ticketOk && !auth) {
      throw unauthorized('valid plugin UI ticket or authentication required');
    }
    const installedPlugin = engine.getInstalled(pluginId);
    if (!installedPlugin || !installedPlugin.enabled) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Plugin not found or disabled' }));
      return true;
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
      assetHeaders['Content-Security-Policy'] = buildDiskPluginHtmlCsp(pluginId, url, req);
    } else if (lowerCt.includes('svg')) {
      assetHeaders['Content-Security-Policy'] = "sandbox; default-src 'none'";
    } else if (lowerCt.includes('xml')) {
      assetHeaders['Content-Security-Policy'] = "sandbox; default-src 'none'";
    }
    res.writeHead(200, assetHeaders);
    // Relative references inside a nested page (`sub/page.html`) resolve against its own directory.
    const assetBaseDir = `/plugin-ui/${encodeURIComponent(pluginId)}/${
      assetPath.includes('/') ? assetPath.slice(0, assetPath.lastIndexOf('/') + 1) : ''
    }`;
    res.end(
      lowerCt.includes('html') || lowerCt.includes('xhtml')
        ? maybeRewritePluginHtml(asset.data, asset.contentType, pluginId, ticketOk ? ticket : null, auth, engine, assetBaseDir)
        : asset.data,
    );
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
        userRole: auth.user.role,
      });
      if (target) {
        const rpc = createTargetRpc(target, deps.agyRuntime?.tunnelHub);
        projects = await listAgyProjectsWithRpc(rpc, { mountPrefix: AGY_REMOTE_MOUNT_PREFIX }).catch(() => []);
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
    const allowBuiltinOverride = body.allowBuiltinOverride === true;
    const plugin = engine.createCustomPlugin({ manifest: rawManifest, config, enabled, allowBuiltinOverride });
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
    const pluginId = safeDecodeUriComponent(configMatch[1]!);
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
    const pluginId = safeDecodeUriComponent(actionMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const reqAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (pluginId === 'markdown-exporter' && !reqAgentId) {
      throw badRequest('agentId is required for markdown-exporter');
    }
    const resolvedAgentId = resolveAuthorizedPluginAgentId(deps, auth, reqAgentId);
    const result = await engine.executeAction(pluginId, {
      actionId: typeof body.actionId === 'string' ? body.actionId : undefined,
      slotId: typeof body.slotId === 'string' ? body.slotId : undefined,
      agentId: resolvedAgentId,
      userId: auth.user.id,
      payload:
        body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  /* ---------------------- /local/plugins/:id/state ---------------------- */
  const stateBaseMatch = /^\/local\/plugins\/([^/]+)\/state(?:\/([^/]+))?$/.exec(pathname);
  if (stateBaseMatch && (method === 'GET' || method === 'PUT' || method === 'PATCH' || method === 'POST' || method === 'DELETE')) {
    const pluginId = safeDecodeUriComponent(stateBaseMatch[1]!);
    const keyFromPath = stateBaseMatch[2] ? safeDecodeUriComponent(stateBaseMatch[2]) : undefined;
    const plugin = engine.getInstalled(pluginId);
    if (!plugin) throw notFound(`plugin not found: ${pluginId}`);
    if (!plugin.enabled) throw forbidden(`plugin "${pluginId}" is disabled`);

    const isRead = method === 'GET';
    if (isRead && !canPluginReadState(plugin.manifest)) {
      throw forbidden(`plugin "${pluginId}" lacks state:read permission`);
    }
    if (!isRead && !canPluginWriteState(plugin.manifest)) {
      throw forbidden(`plugin "${pluginId}" lacks state:write permission`);
    }

    const resolveScopeAndAgent = (rawScope: unknown, rawAgentId: unknown): { scope: PluginStateScope; agentId?: string } => {
      const scope: PluginStateScope = rawScope === 'agent' ? 'agent' : 'user';
      if (scope === 'agent') {
        const cleanAgentId = typeof rawAgentId === 'string' ? rawAgentId.trim() : '';
        if (!cleanAgentId) {
          throw badRequest('agentId is required when scope is "agent"');
        }
        if (!deps.auth) {
          throw forbidden('authorization service unavailable');
        }
        deps.auth.assertAgentAccess(auth, cleanAgentId);
        return { scope: 'agent', agentId: cleanAgentId };
      }
      return { scope: 'user' };
    };

    if (method === 'GET') {
      const key = keyFromPath ?? (url.searchParams.get('key')?.trim() || undefined);
      const { scope, agentId } = resolveScopeAndAgent(
        url.searchParams.get('scope') ?? undefined,
        url.searchParams.get('agentId') ?? undefined,
      );
      if (key) {
        const entry = engine.stateStore.get({ pluginId, ownerUserId: auth.user.id, key, scope, agentId });
        sendJson(res, 200, {
          ok: true,
          found: Boolean(entry),
          key,
          scope,
          agentId: agentId ?? null,
          value: entry ? entry.value : null,
          ...(entry ? { updatedAtMs: entry.updatedAtMs } : {}),
        });
      } else {
        const prefix = url.searchParams.get('prefix') ?? undefined;
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const entries = engine.stateStore.list({
          pluginId,
          ownerUserId: auth.user.id,
          scope,
          agentId,
          prefix,
          limit: limit && Number.isFinite(limit) ? limit : undefined,
        });
        sendJson(res, 200, { ok: true, scope, agentId: agentId ?? null, entries });
      }
      return true;
    }

    if (method === 'DELETE') {
      const key = keyFromPath ?? (url.searchParams.get('key')?.trim() || '');
      if (!key) throw badRequest('state key is required');
      const { scope, agentId } = resolveScopeAndAgent(
        url.searchParams.get('scope') ?? undefined,
        url.searchParams.get('agentId') ?? undefined,
      );
      const deleted = engine.stateStore.delete({ pluginId, ownerUserId: auth.user.id, key, scope, agentId });
      sendJson(res, 200, { ok: true, deleted, key, scope, agentId: agentId ?? null });
      return true;
    }

    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const key = keyFromPath ?? (typeof body.key === 'string' ? body.key.trim() : '');
    if (!key) throw badRequest('state key is required');
    const { scope, agentId } = resolveScopeAndAgent(body.scope, body.agentId);
    const entry = engine.stateStore.set({
      pluginId,
      ownerUserId: auth.user.id,
      key,
      value: body.value,
      scope,
      agentId,
    });
    sendJson(res, 200, { ok: true, entry });
    return true;
  }

  /* ---------------------- /local/plugins/:id/events ---------------------- */
  const pluginEventsMatch = /^\/local\/plugins\/([^/]+)\/events$/.exec(pathname);
  if (pluginEventsMatch && method === 'POST') {
    const pluginId = safeDecodeUriComponent(pluginEventsMatch[1]!);
    const plugin = engine.getInstalled(pluginId);
    if (!plugin || !plugin.enabled) throw notFound(`plugin not found or disabled: ${pluginId}`);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const eventName = typeof body.event === 'string' ? body.event.trim() : '';
    if (!eventName) throw badRequest('event is required');
    const declaredEvents = plugin.manifest?.events ?? [];
    if (!declaredEvents.includes(eventName) && !declaredEvents.includes('*')) {
      throw forbidden(`event "${eventName}" is not declared in plugin "${pluginId}" manifest.events`);
    }
    const data =
      body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : {};
    const topAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    const dataAgentId = typeof data.agentId === 'string' && data.agentId.trim() ? data.agentId.trim() : undefined;
    const reqAgentId = topAgentId ?? dataAgentId;
    if (reqAgentId) {
      if (!deps.auth) throw forbidden('authorization service unavailable');
      deps.auth.assertAgentAccess(auth, reqAgentId);
    }
    if (dataAgentId && dataAgentId !== reqAgentId) {
      if (!deps.auth) throw forbidden('authorization service unavailable');
      deps.auth.assertAgentAccess(auth, dataAgentId);
    }
    const trig = engine.getTriggerEngine();
    if (!trig) throw badRequest('plugin trigger engine unavailable');
    const sanitizedData = reqAgentId
      ? { ...data, agentId: reqAgentId }
      : (() => {
          const copy = { ...data };
          delete copy.agentId;
          return copy;
        })();
    const out = await trig.handleEvent({
      pluginId,
      event: eventName,
      ownerUserId: auth.user.id,
      data: sanitizedData,
    });
    sendJson(res, 200, { ...out, pluginId, event: eventName });
    return true;
  }

  /* ---------------------- /local/plugins/:id/schedules ---------------------- */
  const schedulesMatch = /^\/local\/plugins\/([^/]+)\/schedules(?:\/([^/]+))?$/.exec(pathname);
  if (schedulesMatch && (method === 'GET' || method === 'POST' || method === 'DELETE')) {
    const pluginId = safeDecodeUriComponent(schedulesMatch[1]!);
    const scheduleId = schedulesMatch[2] ? safeDecodeUriComponent(schedulesMatch[2]) : undefined;
    const plugin = engine.getInstalled(pluginId);
    if (!plugin || !plugin.enabled) throw notFound(`plugin not found or disabled: ${pluginId}`);
    const isRead = method === 'GET';
    if (isRead && !canPluginReadSchedules(plugin.manifest)) {
      throw forbidden(`plugin "${pluginId}" lacks schedules:read permission`);
    }
    if (!isRead && !canPluginWriteSchedules(plugin.manifest)) {
      throw forbidden(`plugin "${pluginId}" lacks schedules:write permission`);
    }
    if (method === 'GET') {
      const reqAgentId = url.searchParams.get('agentId')?.trim() || undefined;
      if (reqAgentId) {
        if (!deps.auth) throw forbidden('authorization service unavailable');
        deps.auth.assertAgentAccess(auth, reqAgentId);
      }
      const schedules = listPluginSchedules(deps.db, {
        pluginId,
        ownerUserId: auth.user.id,
        agentId: reqAgentId,
      });
      sendJson(res, 200, { ok: true, schedules });
      return true;
    }
    if (method === 'DELETE') {
      const targetId = scheduleId ?? url.searchParams.get('id')?.trim() ?? '';
      if (!targetId) throw badRequest('scheduleId is required');
      const deleted = cancelPluginSchedule(deps.db, {
        pluginId,
        ownerUserId: auth.user.id,
        scheduleId: targetId,
      });
      if (!deleted) throw notFound(`plugin schedule not found: ${targetId}`);
      sendJson(res, 200, { ok: true, deleted: true, id: targetId });
      return true;
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const reqAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    const resolvedAgentId = resolveAuthorizedPluginAgentId(deps, auth, reqAgentId);
    if (!resolvedAgentId) throw badRequest('agentId is required');
    const cron = typeof body.cron === 'string' ? body.cron.trim() : undefined;
    const rawDue = body.dueAt ?? body.runAtMs;
    const runAtMs =
      typeof rawDue === 'number' && Number.isFinite(rawDue)
        ? rawDue
        : typeof rawDue === 'string' && rawDue.trim() && Number.isFinite(Date.parse(rawDue.trim()))
          ? Date.parse(rawDue.trim())
          : undefined;
    const name = String(body.name ?? body.title ?? `${plugin.name} schedule`).trim() || `${plugin.name} schedule`;
    const payload =
      body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? { name, message: name, ...(body.payload as Record<string, unknown>) }
        : { name, message: name };
    const created = insertPluginSchedule(deps.db, {
      pluginId,
      agentId: resolvedAgentId,
      ownerUserId: auth.user.id,
      name,
      cron,
      runAtMs,
      timeZone: typeof body.timeZone === 'string' ? body.timeZone : null,
      payload,
    });
    ensurePluginScheduleTrigger({
      triggers: engine.getTriggerEngine(),
      plugin,
      agentId: resolvedAgentId,
      ownerUserId: auth.user.id,
      role: auth.user.role,
    });
    sendJson(res, 201, { ok: true, schedule: created, id: created.id, agentId: resolvedAgentId });
    return true;
  }

  /* ---------------------- /local/plugins/:id/ui ---------------------- */
  const localUiMatch = /^\/local\/plugins\/([^/]+)\/ui$/.exec(pathname);
  if (localUiMatch && method === 'GET') {
    const pluginId = safeDecodeUriComponent(localUiMatch[1]!);
    const installedPlugin = engine.getInstalled(pluginId);
    if (!installedPlugin || !installedPlugin.enabled) {
      throw notFound(`plugin not found or disabled: ${pluginId}`);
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
        'Content-Security-Policy': buildDiskPluginHtmlCsp(pluginId, url, req),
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
    const machineId = safeDecodeUriComponent(pluginCmdMatch[1]!);
    const pluginId = safeDecodeUriComponent(pluginCmdMatch[2]!);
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
    if (!installed) {
      throw notFound(`plugin not found: ${pluginId}`);
    }
    if (!installed.enabled) {
      throw forbidden(`plugin is disabled: ${pluginId}`);
    }
    const reqAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (pluginId === 'markdown-exporter' && !reqAgentId) {
      throw badRequest('agentId is required for markdown-exporter');
    }
    const resolvedAgentId = resolveAuthorizedPluginAgentId(deps, auth, reqAgentId);
    const result = await engine.executeAction(pluginId, {
      actionId: command,
      agentId: resolvedAgentId,
      userId: auth.user.id,
      payload: {
        ...(body.args && typeof body.args === 'object' ? (body.args as Record<string, unknown>) : {}),
        ...(machineId && machineId !== 'local' ? { machineId } : {}),
      },
    });
    sendJson(res, 200, { ok: result.ok, data: { machineId, pluginId, command, result } });
    return true;
  }

  return false;
}
