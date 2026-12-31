import type { AuthContext } from '../../auth/service.js';
import { badRequest, HttpError, notFound, readJson, sendJson } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { handleAiServerRoute } from '../aiserver-routes.js';
import { handleExtRoutes } from '../ext-routes.js';
import { handleLocalRoute } from '../local-routes.js';
import { handleChangePassword } from './auth.js';
import type { RequestContext } from './context.js';
import { handleDeviceCanvas } from './shared-content.js';

export async function handleDeviceRoutes(ctx: RequestContext, auth: AuthContext): Promise<void> {
  const { req, res, url, method, publicOrigin, services, rateLimiter, fetchImpl } = ctx;
  const { pathname } = url;
  if (pathname === '/web/api/change-password' && method === 'POST') {
    await handleChangePassword(ctx, auth);
    return;
  }

  if (pathname.startsWith('/aiserver.v1.')) {
    const handledAi = await handleAiServerRoute(req, res, pathname, auth, {
      db: services.db,
      auth: services.auth,
      connectors: services.connectors,
      boxManager: services.boxManager,
      rpc: services.rpc,
    });
    if (!handledAi) throw notFound(`unknown ConnectRPC route: ${pathname}`);
    return;
  }

  if (handleDeviceCanvas(ctx, auth)) return;

  if (pathname.startsWith('/api/')) {
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    const rawRpcMethod = pathname.slice('/api/'.length);
    const rpcMethod = rawRpcMethod.startsWith('box:') ? rawRpcMethod.slice(4) : rawRpcMethod;
    // API_CONTRACT §2.3: sendPrompt body limit 256 KB (enforced even for chunked bodies)
    const maxBodyBytes = rpcMethod === 'sendPrompt' ? 256 * 1024 : 40 * 1024 * 1024;
    const body = await readJson(req, maxBodyBytes);
    const result = await services.rpc.dispatch(rpcMethod, body, auth, req);
    sendJson(res, 200, result);
    return;
  }

  if (pathname.startsWith('/local/')) {
    if (pathname === '/local/mcp' || pathname.startsWith('/local/mcp/')) {
      const handledMcp = await services.mcp.handleLocalMcpRoutes(req, res, url, auth, publicOrigin);
      if (handledMcp) return;
    }
    if (
      pathname.startsWith('/local/audio/') ||
      pathname === '/local/voice/session' ||
      pathname === '/local/voice/memo/retry' ||
      pathname === '/local/voice/replay' ||
      pathname === '/local/voice/replay/stream' ||
      pathname === '/local/avatar/generate'
    ) {
      rateLimiter.consumeOrThrow(
        `media:${auth.user.id}:${req.socket.remoteAddress ?? ''}`,
        60,
        60_000,
        'media/voice rate limit exceeded',
      );
    }
    const handledExt = await handleExtRoutes(req, res, url, auth, {
      db: services.db,
      auth: services.auth,
      scheduler: services.scheduler,
      hotReloadConfig: (scope, changedAgentId) => services.hotReloadConfig(scope, changedAgentId),
    });
    if (handledExt) return;
    const handled = await handleLocalRoute(
      req,
      res,
      url,
      auth,
      {
        db: services.db,
        auth: services.auth,
        bus: services.bus,
        router: services.router,
        kernel: services.kernel,
        hotReloadConfig: (scope, changedAgentId) => services.hotReloadConfig(scope, changedAgentId),
        boxManager: services.boxManager,
        connectors: services.connectors,
        cuaRelay: services.cuaRelay,
        scheduler: services.scheduler,
        attachments: services.attachments,
        voice: services.voice,
        localExec: services.localExec,
        agyRuntime: services.agyRuntime,
        workbenchRuntime: services.workbenchRuntime,
        oauth: services.oauth,
        composio: services.composio,
        modelOAuth: services.modelOAuth,
        linkPreview: services.linkPreview,
        updates: services.updates,
        rpc: services.rpc,
        push: services.push,
        fetchImpl,
      },
      publicOrigin,
    );
    if (!handled) throw notFound(`unknown local route: ${pathname}`);
    return;
  }

  if (pathname === '/events' && method === 'GET') {
    const lastEventId =
      (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null) ??
      url.searchParams.get('lastEventId');
    services.bus.subscribeEvents({
      res,
      userId: auth.user.id,
      deviceId: auth.device?.id ?? null,
      role: auth.user.role,
      channelsQuery: url.searchParams.get('channels'),
      lastEventId,
      slimAvatars: req.headers['x-sand-slim-avatars'] === '1',
    });
    return;
  }

  if (pathname === '/notifications/events' && method === 'GET') {
    const lastEventId =
      typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null;
    services.bus.subscribeNotifications({
      res,
      userId: auth.user.id,
      deviceId: auth.device?.id ?? null,
      foreground: req.headers['x-rokbot-foreground'] === '1',
      lastEventId,
    });
    return;
  }

  if (pathname === '/notifications' && method === 'DELETE') {
    const res0 = services.db.db.prepare('DELETE FROM notifications WHERE user_id = ?').run(auth.user.id);
    services.db.setJsonScope(`notifications-cleared:${auth.user.id}`, { clearedAtMs: Date.now() });
    sendJson(res, 200, { ok: true, cleared: res0.changes });
    return;
  }

  if (pathname === '/notifications/test' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const requestedAgentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    let agentId = requestedAgentId;
    if (agentId) {
      services.auth.assertAgentAccess(auth, agentId);
    } else {
      const userAgents = services.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
      const defaultAgent = userAgents.find((a) => a.id === 'main') ?? userAgents[0];
      if (!defaultAgent) {
        throw notFound('agent not found');
      }
      agentId = defaultAgent.id;
    }
    const bypassForeground = body.bypassForeground !== false;
    const suppressed = services.bus.hasForegroundClient(auth.user.id) && !bypassForeground;
    const notificationId = uuid();
    const createdAt = new Date().toISOString();
    const deepLink = `rokbot-local://agent/${agentId}`;
    const notif = {
      id: notificationId,
      type: 'test',
      agentId,
      title: 'Test Notification',
      body: 'Push delivery check from RokBot Host',
      createdAt,
      deepLink,
    };
    services.db.db
      .prepare(
        'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(notificationId, auth.user.id, agentId, 'test', notif.title, notif.body, deepLink, createdAt, Date.now());
    services.bus.publishNotification(auth.user.id, notif);
    const pushResults = suppressed
      ? []
      : await services.push.dispatchToUserDevices(auth.user.id, notif);
    const pushResult =
      suppressed
        ? null
        : pushResults[0] ??
          (await services.push.dispatchToDeviceConfig(
            auth.device?.pushConfig as Record<string, unknown> | undefined,
            notif,
          ));
    sendJson(res, 200, {
      ok: true,
      delivered: !suppressed,
      suppressed,
      ...(suppressed ? { reason: 'foreground' } : {}),
      provider: String(auth.device?.pushConfig?.provider ?? 'sse'),
      ...(pushResult ? { pushResult } : {}),
      ...(pushResults.length > 0 ? { pushResults } : {}),
      notificationId,
    });
    return;
  }

  if (pathname === '/notifications/read-all' && method === 'POST') {
    const readAtMs = Date.now();
    services.db.setJsonScope(`notifications-read:${auth.user.id}`, { readAtMs });
    services.db.setJsonScope(`notifications-read-ids:${auth.user.id}`, []);
    services.bus.publish(
      'notifications-read',
      { userId: auth.user.id, readAtMs, all: true },
      { ownerUserId: auth.user.id },
    );
    sendJson(res, 200, { ok: true, readAtMs });
    return;
  }

  const singleNotifReadMatch = /^\/notifications\/([^/]+)\/read$/.exec(pathname);
  if (singleNotifReadMatch && method === 'POST') {
    let notifId: string;
    try {
      notifId = decodeURIComponent(singleNotifReadMatch[1]!);
    } catch {
      throw badRequest('invalid notification id');
    }
    services.db.db.transaction(() => {
      const existing = services.db.getJsonScope<string[]>(`notifications-read-ids:${auth.user.id}`, []);
      const nextSet = new Set(Array.isArray(existing) ? existing : []);
      nextSet.add(notifId);
      const nextList = [...nextSet].slice(-500);
      services.db.setJsonScope(`notifications-read-ids:${auth.user.id}`, nextList);
    })();
    services.bus.publish(
      'notifications-read',
      { userId: auth.user.id, notificationId: notifId },
      { ownerUserId: auth.user.id },
    );
    sendJson(res, 200, { ok: true, id: notifId });
    return;
  }

  if (pathname === '/notifications' && method === 'GET') {
    const readAtMs = services.db.getJsonScope<{ readAtMs?: number }>(`notifications-read:${auth.user.id}`, {}).readAtMs ?? 0;
    const readIdsRaw = services.db.getJsonScope<string[]>(`notifications-read-ids:${auth.user.id}`, []);
    const readIdSet = new Set(Array.isArray(readIdsRaw) ? readIdsRaw : []);
    const rows = services.db.db
      .prepare(
        'SELECT id, type, agent_id, title, body, created_at_iso, deep_link, created_at_ms FROM notifications WHERE user_id = ? ORDER BY created_at_ms DESC LIMIT 100',
      )
      .all(auth.user.id) as Record<string, unknown>[];
    sendJson(
      res,
      200,
      rows.map((r) => ({
        id: String(r.id),
        type: String(r.type),
        agentId: String(r.agent_id),
        title: String(r.title),
        body: String(r.body),
        createdAt: String(r.created_at_iso),
        deepLink: String(r.deep_link),
        read: Number(r.created_at_ms) <= readAtMs || readIdSet.has(String(r.id)),
      })),
    );
    return;
  }

  throw notFound(`not found: ${pathname}`);
}
