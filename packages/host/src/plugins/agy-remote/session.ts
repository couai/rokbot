import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AuthContext } from '../../auth/service.js';
import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';
import type { RemotePluginHost } from '../types.js';
import { AGY_REMOTE_PLUGIN_ID } from './constants.js';
import type { AgyRuntimeContext } from './discovery.js';

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface AgyRemoteHttpDeps {
  db: HostDatabase;
  engine: RemotePluginHost;
  bus: EventBus;
  runtime?: AgyRuntimeContext;
  upstreamTimeoutMs?: number;
}

function getSessionSecret(db: HostDatabase): string {
  const existing = db.getJsonScope<string | null>('agy_remote_session_secret', null);
  if (typeof existing === 'string' && existing.length >= 32) return existing;
  const fresh = crypto.randomBytes(32).toString('hex');
  db.setJsonScope('agy_remote_session_secret', fresh);
  return fresh;
}

function signSessionCookieValue(db: HostDatabase, userId: string): string {
  const secret = getSessionSecret(db);
  const payload = Buffer.from(
    JSON.stringify({ userId, exp: Date.now() + SESSION_TTL_MS }),
    'utf8',
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAgySessionCookie(
  db: HostDatabase,
  cookieHeader: string | undefined,
): { userId: string } | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)rokbot_agy_session=([^;\s]+)/);
  if (!match?.[1]) return null;
  let raw: string;
  try {
    raw = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!payload || !sig) return null;
  const secret = getSessionSecret(db);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      userId?: string;
      exp?: number;
    };
    if (!parsed.userId || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    return { userId: parsed.userId };
  } catch {
    return null;
  }
}

export function checkAgyAuth(
  req: IncomingMessage,
  url: URL,
  auth: AuthContext | null,
  deps: AgyRemoteHttpDeps,
): { ok: true; userId: string; userRole: 'admin' | 'member'; isBearerAuth: boolean; setCookieValue?: string } | { ok: false } {
  if (auth) {
    const existingSess = verifyAgySessionCookie(deps.db, req.headers.cookie);
    return {
      ok: true,
      userId: auth.user.id,
      userRole: auth.user.role,
      isBearerAuth: auth.via === 'bearer',
      setCookieValue:
        existingSess && existingSess.userId === auth.user.id
          ? undefined
          : signSessionCookieValue(deps.db, auth.user.id),
    };
  }
  const ticket = url.searchParams.get('ticket');
  if (ticket) {
    const verified = deps.engine.verifyUiTicketDetails(AGY_REMOTE_PLUGIN_ID, ticket);
    if (verified) {
      const user = deps.db.getUserById(verified.userId);
      if (!user) return { ok: false };
      return {
        ok: true,
        userId: verified.userId,
        userRole: user.role,
        isBearerAuth: false,
        setCookieValue: signSessionCookieValue(deps.db, verified.userId),
      };
    }
  }
  const sess = verifyAgySessionCookie(deps.db, req.headers.cookie);
  if (sess) {
    const user = deps.db.getUserById(sess.userId);
    if (!user) return { ok: false };
    return { ok: true, userId: sess.userId, userRole: user.role, isBearerAuth: false };
  }
  return { ok: false };
}
