import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { hashPasswordAsync, verifyPasswordAsync } from '../../auth/passwords.js';
import { WEB_COOKIE_NAME, type AuthContext, type AuthService } from '../../auth/service.js';
import { getMcpServerForBus, getMcpServerForDb } from '../../mcp/server.js';
import { badRequest, cookie, forbidden, HttpError, isHttpsRequest, parseCookies, readJson, sendJson } from '../../util/http.js';
import { sha256Hex, TOKEN_RE } from '../../util/ids.js';
import { getVoiceGatewayForBus, getVoiceGatewayForDb } from '../voice.js';
import type { RequestContext } from './context.js';

/** Proxies can also use tickets. Their handlers decide whether a device session is required. */
export async function optionalDeviceAuthAsync(auth: AuthService, req: IncomingMessage): Promise<AuthContext | null> {
  try {
    return await auth.authenticateDeviceRequestAsync(req);
  } catch {
    return null;
  }
}

export async function handleAuthRoutes(ctx: RequestContext): Promise<boolean> {
  const { req, res, url: { pathname }, method, publicOrigin, services, rateLimiter } = ctx;
  if ((pathname === '/connect/login' || pathname === '/connect/pair') && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    rateLimiter.consumeOrThrow(`connect-login:${remoteIp}`, 30, 60_000, 'too many login attempts; retry later');
    const cookies = parseCookies(req.headers.cookie);
    const existingWebToken = cookies[WEB_COOKIE_NAME];
    const existingWebDev =
      existingWebToken && TOKEN_RE.test(existingWebToken)
        ? services.db.getDeviceByTokenHash(sha256Hex(existingWebToken))
        : null;
    const result = await services.auth.loginAsync(
      {
        deviceName: String(body.deviceName ?? ''),
        platform: String(body.platform ?? 'desktop'),
        clientKind: typeof body.clientKind === 'string' ? body.clientKind : undefined,
        clientDeviceId: typeof body.clientDeviceId === 'string' ? body.clientDeviceId : undefined,
        bundleId: typeof body.bundleId === 'string' ? body.bundleId : undefined,
        appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
        pairingKey: typeof body.pairingKey === 'string' ? body.pairingKey : undefined,
        password: typeof body.password === 'string' ? body.password : undefined,
        username: typeof body.username === 'string' ? body.username : undefined,
        reuseDeviceId: existingWebDev?.id,
      },
      publicOrigin,
      remoteIp,
    );
    services.db.recordSecurityAudit({
      eventType: 'device_login',
      actorUserId: result.user.id,
      actorDeviceId: result.deviceId,
      targetId: result.deviceId,
      remoteIp,
      outcome: 'allowed',
      detail: { platform: result.platform, username: result.user.username },
    });
    const headers: Record<string, string> = {};
    if (result.platform === 'web') {
      headers['Set-Cookie'] = cookie(WEB_COOKIE_NAME, result.token, {
        maxAgeSec: 30 * 86400,
        sameSite: 'Strict',
        secure: isHttpsRequest(req),
      });
    }
    const tailcatSummary = services.tailcat.getClientSummary();
    sendJson(
      res,
      201,
      {
        deviceId: result.deviceId,
        token: result.token,
        gatewayUrl: result.gatewayUrl,
        notificationUrl: result.notificationUrl,
        user: result.user,
        ...(tailcatSummary.link ? { tailcatLink: tailcatSummary.link } : {}),
        tailcat: tailcatSummary,
      },
      headers,
    );
    return true;
  }

  if (pathname === '/connect/status' && method === 'GET') {
    const auth = await services.auth.authenticateDeviceRequestAsync(req);
    sendJson(res, 200, {
      deviceId: auth.device?.id ?? 'web',
      deviceName: auth.device?.deviceName ?? auth.user.displayName,
      platform: auth.device?.platform ?? 'web',
      connected: true,
      needsModel: services.router.needsModel(),
      brand: 'RokBot',
      hostName: os.hostname(),
      lastSeenAt: auth.device?.lastSeenAtMs ?? Date.now(),
      user: {
        id: auth.user.id,
        username: auth.user.username,
        displayName: auth.user.displayName,
        role: auth.user.role,
      },
      tailcat: services.tailcat.getClientSummary(),
    });
    return true;
  }

  if (pathname === '/connect/attachment' && method === 'POST') {
    const auth = await services.auth.authenticateDeviceRequestAsync(req);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const fileUrl = typeof body.url === 'string' ? body.url : '';
    const explicitAgentId =
      typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    const cleaned = fileUrl.startsWith('file://') ? fileUrl.slice(7) : fileUrl;
    const absCleaned = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(services.db.agentsDir, cleaned);
    const realAgentsDir = await services.attachments.getRealAgentsDirAsync();
    const relLogical = path.relative(services.db.agentsDir, absCleaned);
    const relReal = path.relative(realAgentsDir, absCleaned);
    const pickedRel =
      relLogical && !relLogical.startsWith('..') && !path.isAbsolute(relLogical)
        ? relLogical
        : relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)
          ? relReal
          : '';
    const inferredAgentId = explicitAgentId ?? (pickedRel ? pickedRel.split(path.sep)[0] : undefined);
    if (!inferredAgentId) {
      throw forbidden('connect/attachment: cannot infer target agent');
    }
    services.auth.assertAgentAccess(auth, inferredAgentId);
    const targetPath =
      !explicitAgentId && !path.isAbsolute(cleaned) && !fileUrl.startsWith('file://')
        ? absCleaned
        : fileUrl;
    sendJson(res, 200, await services.attachments.readImageDataUrlAsync(targetPath, true, inferredAgentId));
    return true;
  }

  if (pathname === '/web/api/session' && method === 'GET') {
    try {
      const auth = await services.auth.authenticateDeviceRequestAsync(req);
      sendJson(res, 200, {
        authenticated: true,
        deviceId: auth.device?.id ?? null,
        user: {
          id: auth.user.id,
          username: auth.user.username,
          displayName: auth.user.displayName,
          role: auth.user.role,
        },
      });
    } catch {
      sendJson(res, 200, { authenticated: false, deviceId: null, user: null });
    }
    return true;
  }

  if (pathname === '/web/api/logout' && method === 'POST') {
    let authenticated = false;
    try {
      const auth = await services.auth.authenticateDeviceRequestAsync(req);
      authenticated = true;
      if (auth.device) {
        services.db.revokeDevice(auth.device.id);
        services.boxManager.revokeTicketsForDevice(auth.device.id);
        services.bus.disconnectDevice(auth.device.id);
        (services.voice ?? getVoiceGatewayForDb(services.db) ?? getVoiceGatewayForBus(services.bus))?.disconnectDevice(
          auth.device.id,
        );
        if (auth.device.tokenHash) {
          (services.mcp ?? getMcpServerForDb(services.db) ?? getMcpServerForBus(services.bus))?.disconnectTokenHashes([
            auth.device.tokenHash,
          ]);
        }
      }
    } catch {
      // Only clear cookie when authenticateDeviceRequestAsync succeeded.
    }
    sendJson(
      res,
      200,
      { ok: true },
      authenticated
        ? { 'Set-Cookie': cookie(WEB_COOKIE_NAME, '', { maxAgeSec: 0, sameSite: 'Strict', secure: isHttpsRequest(req) }) }
        : undefined,
    );
    return true;
  }
  return false;
}

export async function handleChangePassword(ctx: RequestContext, auth: AuthContext): Promise<void> {
  const { req, res, services, rateLimiter } = ctx;
  const ip = req.socket?.remoteAddress || 'unknown';
  rateLimiter.consumeOrThrow(
    `web-chpw:${auth.user.id}:${ip}`,
    10,
    15 * 60_000,
    'too many password change attempts',
  );
  const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  if (!(await verifyPasswordAsync(currentPassword, auth.user.passwordHash))) {
    throw new HttpError(403, 'current password is incorrect');
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    throw badRequest('newPassword must be 8..128 characters');
  }
  services.db.updateUserPassword(auth.user.id, await hashPasswordAsync(newPassword));
  services.db.deleteAdminSessionsForUser(auth.user.id, null);
  if (body.revokeOtherDevices === true) {
    const keepDeviceId = auth.device?.id ?? null;
    const otherDevices = services.db
      .listDevices(auth.user.id)
      .filter((d) => d.id !== keepDeviceId);
    services.db.revokeOtherDevices(auth.user.id, keepDeviceId);
    const voice = services.voice ?? getVoiceGatewayForDb(services.db) ?? getVoiceGatewayForBus(services.bus);
    if (!keepDeviceId) {
      services.boxManager.revokeTicketsForUser(auth.user.id);
      voice?.disconnectUser(auth.user.id);
    } else {
      for (const dev of otherDevices) {
        services.boxManager.revokeTicketsForDevice(dev.id);
        voice?.disconnectDevice(dev.id);
      }
    }
    services.bus.disconnectOtherUserDevices(auth.user.id, keepDeviceId);
    const revokedTokenHashes = otherDevices
      .map((d) => d.tokenHash)
      .filter((h): h is string => Boolean(h));
    if (revokedTokenHashes.length > 0) {
      (services.mcp ?? getMcpServerForDb(services.db) ?? getMcpServerForBus(services.bus))?.disconnectTokenHashes(
        revokedTokenHashes,
      );
    }
  }
  sendJson(res, 200, { ok: true });
}
