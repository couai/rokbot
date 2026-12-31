import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ADMIN_COOKIE_NAME } from '../../../auth/service.js';
import { SUPPORTED_LOCALES, normalizeLocaleCode, isSupportedLocale } from '@rokbot/protocol';
import { badRequest, cookie, forbidden, HttpError, isHttpsRequest, readJson, sendJson } from '../../../util/http.js';
import { HOST_BOOT_ID, HOST_VERSION } from '../../rpc.js';
import type { AdminDeps } from '../../route-deps.js';
import { adminRateLimiter } from './context.js';

const localeMessagesCache = new Map<string, Record<string, string>>();

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export async function handleAdminPublicRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  sub: string,
  deps: AdminDeps,
  isLocalRequest: boolean,
): Promise<boolean> {

  if (sub === '/status' && method === 'GET') {
    const initialized = deps.auth.isInitialized();
    sendJson(res, 200, {
      ok: true,
      initialized,
      isLocalRequest,
      setupTokenRequired: !initialized && !isLocalRequest,
      hostVersion: HOST_VERSION,
      bootId: deps.bootId ?? HOST_BOOT_ID,
      demoLlm: deps.router.isDemoForced() || !deps.router.hasRealConfiguredKey(),
    });
    return true;
  }

  if (sub === '/locales' && method === 'GET') {
    sendJson(res, 200, { ok: true, locales: SUPPORTED_LOCALES });
    return true;
  }

  const localeMatch = /^\/locales\/([^/]+)$/.exec(sub);
  if (localeMatch && method === 'GET') {
    let rawCode: string;
    try {
      rawCode = decodeURIComponent(localeMatch[1]!);
    } catch {
      throw badRequest('invalid locale code');
    }
    const code = isSupportedLocale(rawCode) ? rawCode : normalizeLocaleCode(rawCode);
    if (code === 'en' || code === 'zh-CN') {
      sendJson(res, 200, { ok: true, code, messages: {} });
      return true;
    }
    const cached = localeMessagesCache.get(code);
    if (cached) {
      sendJson(res, 200, { ok: true, code, messages: cached });
      return true;
    }
    const candidates = [
      path.resolve(process.cwd(), 'packages/host/locales', `${code}.json`),
      path.resolve(process.cwd(), 'locales', `${code}.json`),
      path.resolve(path.dirname(new URL(import.meta.url).pathname), '../locales', `${code}.json`),
      path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../locales', `${code}.json`),
    ];
    for (const file of candidates) {
      try {
        const raw = await fs.promises.readFile(file, 'utf8');
        const messages = JSON.parse(raw) as Record<string, string>;
        localeMessagesCache.set(code, messages);
        sendJson(res, 200, { ok: true, code, messages });
        return true;
      } catch {
        // try next candidate
      }
    }
    localeMessagesCache.set(code, {});
    sendJson(res, 200, { ok: true, code, messages: {} });
    return true;
  }

  if (sub === '/setup' && method === 'POST') {
    if (req.headers['x-rokbot-csrf'] !== '1') {
      throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
    }
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    adminRateLimiter.consumeOrThrow(`admin-setup:${remoteIp}`, 15, 60_000, 'too many setup attempts; retry later');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const hdrTokRaw = req.headers['x-rokbot-setup-token'];
    const hdrTok = Array.isArray(hdrTokRaw) ? hdrTokRaw[0] : hdrTokRaw;
    const suppliedToken = (typeof body.setupToken === 'string' ? body.setupToken : typeof hdrTok === 'string' ? hdrTok : '').trim();
    if (!isLocalRequest || suppliedToken.length > 0) {
      if (!suppliedToken || !deps.auth.verifySetupToken(suppliedToken)) {
        throw forbidden('invalid or missing setup token');
      }
    }
    const user = deps.auth.setupFirstRun({
      username: typeof body.username === 'string' ? body.username : 'admin',
      displayName: typeof body.displayName === 'string' ? body.displayName : 'Admin',
      password: String(body.password ?? ''),
    });
    deps.db.recordSecurityAudit({
      eventType: 'admin_setup',
      actorUserId: user.id,
      targetId: user.id,
      remoteIp,
      outcome: 'allowed',
      detail: { username: user.username },
    });
    const { sessionId } = await deps.auth.createAdminSessionAsync(user.username, String(body.password ?? ''));
    sendJson(
      res,
      201,
      {
        ok: true,
        initialized: true,
        user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
      },
      { 'Set-Cookie': cookie(ADMIN_COOKIE_NAME, sessionId, { maxAgeSec: 7 * 86400, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
    );
    return true;
  }

  if (sub === '/login' && method === 'POST') {
    if (req.headers['x-rokbot-csrf'] !== '1') {
      throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
    }
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    adminRateLimiter.consumeOrThrow(`admin-login:${remoteIp}`, 25, 60_000, 'too many admin login attempts; retry later');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const { sessionId, user } = await deps.auth.createAdminSessionAsync(
      typeof body.username === 'string' ? body.username : undefined,
      String(body.password ?? ''),
    );
    deps.db.recordSecurityAudit({
      eventType: 'admin_login',
      actorUserId: user.id,
      targetId: user.id,
      remoteIp,
      outcome: 'allowed',
      detail: { username: user.username },
    });
    sendJson(
      res,
      200,
      {
        ok: true,
        user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
      },
      { 'Set-Cookie': cookie(ADMIN_COOKIE_NAME, sessionId, { maxAgeSec: 7 * 86400, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
    );
    return true;
  }

  if (sub === '/logout' && method === 'POST') {
    if (req.headers['x-rokbot-csrf'] !== '1') {
      throw new HttpError(403, 'missing x-rokbot-csrf: 1 header');
    }
    deps.auth.destroyAdminSession(req);
    sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': cookie(ADMIN_COOKIE_NAME, '', { maxAgeSec: 0, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
    );
    return true;
  }

  if (sub === '/session' && method === 'GET') {
    const publicUrl = deps.origin ?? `${url.protocol}//${url.host}`;
    const webLoginUrl = `${publicUrl}/web/login`;
    const webClientAvailable = Boolean(
      deps.webDistDir && (await fileExistsAsync(path.join(deps.webDistDir, 'index.html'))),
    );
    const initialized = deps.auth.isInitialized();
    const setupTokenRequired = !initialized && !isLocalRequest;
    try {
      const auth = deps.auth.authenticateAdminSession(req, false);
      sendJson(res, 200, {
        authenticated: true,
        initialized,
        isLocalRequest,
        setupTokenRequired,
        publicUrl,
        webLoginUrl,
        webClientAvailable,
        user: {
          id: auth.user.id,
          username: auth.user.username,
          displayName: auth.user.displayName,
          role: auth.user.role,
        },
      });
    } catch {
      sendJson(res, 200, {
        authenticated: false,
        initialized,
        isLocalRequest,
        setupTokenRequired,
        publicUrl,
        webLoginUrl,
        webClientAvailable,
        user: null,
      });
    }
    return true;
  }


  return false;
}
