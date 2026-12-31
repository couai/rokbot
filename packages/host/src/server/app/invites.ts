import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPasswordAsync } from '../../auth/passwords.js';
import { WEB_COOKIE_NAME } from '../../auth/service.js';
import { badRequest, cookie, HttpError, isHttpsRequest, readJson, sendJson } from '../../util/http.js';
import { renderInvitePageHtml, resolveInviteToken, type InviteTokenRecord } from '../invite-page.js';
import type { RequestContext } from './context.js';
import { resolveWebDistDir } from './static-assets.js';

const MAX_INVITE_TOKENS = 500;

function isInviteDead(inv: InviteTokenRecord, nowMs: number): boolean {
  if (inv.revokedAtMs) return true;
  if (inv.expiresAtMs && inv.expiresAtMs <= nowMs) return true;
  const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
  const uses = typeof inv.uses === 'number' && inv.uses > 0 ? inv.uses : 0;
  return uses >= maxUses;
}

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function handleInviteRedeem(ctx: RequestContext, token: string): Promise<void> {
  const { req, res, services, rateLimiter, publicOrigin } = ctx;
  const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
  rateLimiter.consumeOrThrow(
    `invite-accept:${remoteIp}`,
    15,
    60_000,
    'too many invite attempts; retry later',
  );
  const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : username;
  const autoLogin = body.autoLogin === true;
  const rawDeviceName = typeof body.deviceName === 'string' ? body.deviceName.trim() : '';
  const safeDeviceName = (rawDeviceName || 'Web Browser').slice(0, 80);

  // Pre-validate invite and credentials and compute scrypt hash asynchronously BEFORE taking the SQLite write lock
  const preInvites = services.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
  const preResolution = resolveInviteToken(preInvites, token);
  if (!preResolution.ok) {
    throw new HttpError(preResolution.status, preResolution.message, undefined, {
      error: preResolution.message,
      reason: preResolution.reason,
    });
  }
  services.auth.validateNewUserCredentials(username, password);
  const passwordHash = await hashPasswordAsync(password);

  // Atomic check-and-increment + user creation inside a single SQLite transaction (prevents maxUses TOCTOU race)
  const redeemTx = services.db.db.transaction(() => {
    const latestInvites = services.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
    const resolution = resolveInviteToken(latestInvites, token);
    if (!resolution.ok) {
      throw new HttpError(resolution.status, resolution.message, undefined, {
        error: resolution.message,
        reason: resolution.reason,
      });
    }
    const createdUser = services.auth.createUserWithHash({
      username,
      displayName: displayName || username,
      passwordHash,
      role: resolution.role,
    });
    const nowMs = Date.now();
    const updatedInvites = latestInvites
      .map((i) => (i.id === resolution.invite.id ? { ...i, uses: (i.uses ?? 0) + 1 } : i))
      .filter((i) => i.id === resolution.invite.id || !isInviteDead(i, nowMs));
    let cappedInvites = updatedInvites;
    if (updatedInvites.length > MAX_INVITE_TOKENS) {
      const head = updatedInvites.slice(0, MAX_INVITE_TOKENS);
      if (head.some((i) => i.id === resolution.invite.id)) {
        cappedInvites = head;
      } else {
        const redeemed = updatedInvites.find((i) => i.id === resolution.invite.id)!;
        cappedInvites = [...head.slice(0, MAX_INVITE_TOKENS - 1), redeemed];
      }
    }
    services.db.setJsonScope('invite_tokens', cappedInvites);
    return { user: createdUser, invite: resolution.invite };
  });
  const { user, invite: redeemedInvite } = redeemTx();
  services.db.recordSecurityAudit({
    eventType: 'invite_redeemed',
    actorUserId: user.id,
    targetId: redeemedInvite.id,
    remoteIp,
    outcome: 'allowed',
    detail: { username: user.username, role: user.role },
  });

  let autoLoginResult: { deviceId: string; token: string } | null = null;
  const headers: Record<string, string> = {};
  if (autoLogin) {
    try {
      const loginRes = await services.auth.loginAsync(
        {
          username: user.username,
          password,
          platform: 'web',
          clientKind: 'web',
          deviceName: safeDeviceName,
        },
        publicOrigin,
        remoteIp,
      );
      autoLoginResult = { deviceId: loginRes.deviceId, token: loginRes.token };
      headers['Set-Cookie'] = cookie(WEB_COOKIE_NAME, loginRes.token, {
        maxAgeSec: 30 * 86400,
        sameSite: 'Strict',
        secure: isHttpsRequest(req),
      });
    } catch {
      // User creation already succeeded; client can still sign in manually via /web/login
    }
  }

  sendJson(
    res,
    201,
    {
      ok: true,
      user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
      webLoginUrl: `${publicOrigin}/web/login`,
      webAppUrl: `${publicOrigin}/web/`,
      ...(autoLoginResult ? { autoLoggedIn: true, deviceId: autoLoginResult.deviceId } : {}),
    },
    headers,
  );
}

export async function handleInviteRoutes(ctx: RequestContext): Promise<boolean> {
  const { req, res, services, rateLimiter, url, method, publicOrigin } = ctx;
  const { pathname } = url;
  const publicInviteApiMatch = /^\/api\/public\/invites\/([^/]+)(?:\/(accept))?\/?$/.exec(pathname);
  const match = publicInviteApiMatch ?? /^\/invite\/([^/]+)\/?$/.exec(pathname);
  if (!match) return false;
  if (!publicInviteApiMatch && method !== 'GET' && method !== 'HEAD' && method !== 'POST') return false;
  let token: string;
  try {
    token = decodeURIComponent(match[1]!);
  } catch {
    throw badRequest('invalid invite token');
  }
  if (publicInviteApiMatch) {
    const action = publicInviteApiMatch[2];
    if (method !== (action === 'accept' ? 'POST' : 'GET')) {
      throw new HttpError(405, 'method not allowed');
    }
  }
  if (method === 'POST') {
    await handleInviteRedeem(ctx, token);
    return true;
  }

  const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
  rateLimiter.consumeOrThrow(
    `invite-inspect:${remoteIp}`,
    60,
    60_000,
    'too many invite requests; retry later',
  );
  const invites = services.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
  const resolution = resolveInviteToken(invites, token);
  const acceptHeader = String(req.headers.accept ?? '').toLowerCase();
  const prefersJson =
    Boolean(publicInviteApiMatch) ||
    url.searchParams.get('format') === 'json' ||
    (acceptHeader.includes('application/json') && !acceptHeader.includes('text/html'));
  if (prefersJson) {
    if (!resolution.ok) {
      throw new HttpError(resolution.status, resolution.message, undefined, {
        error: resolution.message,
        reason: resolution.reason,
      });
    }
    if (method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      label: resolution.label,
      role: resolution.role,
      authMode: 'account-password',
      expiresAtMs: resolution.invite.expiresAtMs ?? null,
      maxUses: resolution.maxUses,
      uses: resolution.uses,
      remainingUses: resolution.remainingUses,
      hostName: os.hostname(),
      webLoginUrl: `${publicOrigin}/web/login`,
    });
    return true;
  }
  const webDist = resolveWebDistDir(ctx);
  const webClientAvailable = Boolean(webDist && (await fileExistsAsync(path.join(webDist, 'index.html'))));
  const html = renderInvitePageHtml({
    token,
    hostName: os.hostname(),
    publicOrigin,
    webClientAvailable,
    resolution,
  });
  res.writeHead(resolution.ok ? 200 : resolution.status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(method === 'HEAD' ? undefined : html);
  return true;
}
