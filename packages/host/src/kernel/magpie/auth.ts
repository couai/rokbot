import type { OAuthAccountSummary } from '@rokbot/protocol';
import { badRequest, notFound } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { ModelOAuthManager } from '../oauth-providers.js';
import { parseTimestampMs } from './normalize.js';
import type { MagpieAuthMethodInfo, MagpieAuthPrompt, RawPluginHookBundle } from './types.js';

export const PENDING_SESSION_TTL_MS = 20 * 60 * 1000;
export const TERMINAL_SESSION_TTL_MS = 5 * 60 * 1000;
export const MAX_PENDING_SESSIONS = 128;

export interface PendingAuthSession {
  sessionId: string;
  providerId: string;
  packageName: string;
  mode: 'auto' | 'code';
  url: string;
  instructions: string;
  status: 'pending' | 'completed' | 'error' | 'cancelled';
  error: string | null;
  account: OAuthAccountSummary | null;
  linkedProviderId: string | null;
  abortController: AbortController;
  callbackFn: (code?: string, ctx?: { signal: AbortSignal }) => Promise<Record<string, unknown>>;
  createdAtMs: number;
  finishedAtMs?: number;
}

function expirePendingSession(s: PendingAuthSession, nowMs: number, reason: string): void {
  if (s.status === 'pending') {
    s.status = 'cancelled';
    s.error = s.error ?? reason;
    s.finishedAtMs = nowMs;
    try {
      s.abortController.abort();
    } catch {
      // ignore abort errors during session cleanup
    }
  }
}

export function prunePendingSessions(
  pendingSessions: Map<string, PendingAuthSession>,
  nowMs = Date.now(),
  maxSize = MAX_PENDING_SESSIONS,
): void {
  for (const [id, s] of pendingSessions) {
    if (s.status === 'pending') {
      if (nowMs - s.createdAtMs >= PENDING_SESSION_TTL_MS) {
        expirePendingSession(s, nowMs, 'Authorization session expired');
        pendingSessions.delete(id);
      }
    } else {
      const finishedAt = s.finishedAtMs ?? s.createdAtMs;
      if (nowMs - finishedAt >= TERMINAL_SESSION_TTL_MS) {
        pendingSessions.delete(id);
      }
    }
  }
  if (pendingSessions.size <= maxSize) return;

  // Prefer evicting terminal sessions before active pending sessions.
  for (const [id, s] of pendingSessions) {
    if (pendingSessions.size <= maxSize) return;
    if (s.status !== 'pending') {
      pendingSessions.delete(id);
    }
  }
  for (const [id, s] of pendingSessions) {
    if (pendingSessions.size <= maxSize) return;
    expirePendingSession(s, nowMs, 'Authorization session evicted due to capacity limit');
    pendingSessions.delete(id);
  }
}

export function cancelAuthSessionsForPackage(
  pendingSessions: Map<string, PendingAuthSession>,
  packageName: string,
): void {
  const nowMs = Date.now();
  for (const [id, s] of pendingSessions) {
    if (s.packageName !== packageName) continue;
    expirePendingSession(s, nowMs, 'Plugin disabled or uninstalled');
    pendingSessions.delete(id);
  }
}

export function authMethodsFor(bundle: RawPluginHookBundle): MagpieAuthMethodInfo[] {
  const methods = Array.isArray(bundle.auth.methods) ? bundle.auth.methods : [];
  return methods.map((mRaw, index) => {
    const m = (mRaw ?? {}) as Record<string, unknown>;
    const type = m.type === 'oauth' ? 'oauth' : 'api';
    const label = typeof m.label === 'string' && m.label.trim() ? m.label.trim() : type.toUpperCase();
    const promptsRaw = Array.isArray(m.prompts) ? m.prompts : [];
    const prompts: MagpieAuthPrompt[] = promptsRaw.map((pRaw) => {
      const p = (pRaw ?? {}) as Record<string, unknown>;
      return {
        key: String(p.key || 'input'),
        type: p.type === 'select' ? 'select' : p.type === 'password' ? 'password' : 'text',
        message: String(p.message || p.key || ''),
        ...(typeof p.placeholder === 'string' ? { placeholder: p.placeholder } : {}),
        ...(Array.isArray(p.options)
          ? {
              options: p.options.map((o) => {
                const oo = (o ?? {}) as Record<string, unknown>;
                return {
                  label: String(oo.label ?? oo.value ?? ''),
                  value: String(oo.value ?? ''),
                  ...(typeof oo.hint === 'string' ? { hint: oo.hint } : {}),
                };
              }),
            }
          : {}),
      };
    });
    if (type === 'api' && prompts.length === 0) {
      prompts.push({
        key: 'key',
        type: 'password',
        message: 'API Key',
        placeholder: 'sk-...',
      });
    }
    return { index, type, label, prompts };
  });
}

export function upsertAuthAccount(
  oauthManager: ModelOAuthManager,
  bundle: RawPluginHookBundle,
  authObj: Record<string, unknown>,
) {
  const isOAuth = authObj.type === 'oauth' || Boolean(authObj.access) || Boolean(authObj.refresh);
  const accessToken = String(authObj.access || authObj.key || 'magpie-plugin-session').trim();
  const refreshToken = typeof authObj.refresh === 'string' && authObj.refresh.trim() ? authObj.refresh.trim() : undefined;
  const expiresAtMs = parseTimestampMs(authObj.expires) ?? undefined;
  const accountEmail =
    (typeof authObj.accountId === 'string' && authObj.accountId.trim()) ||
    (typeof authObj.email === 'string' && authObj.email.trim()) ||
    (typeof authObj.user === 'string' && authObj.user.trim()) ||
    undefined;
  const planType = typeof authObj.plan === 'string' && authObj.plan.trim() ? authObj.plan.trim() : undefined;

  const storedPayload: Record<string, unknown> = isOAuth
    ? { ...authObj, type: 'oauth', access: accessToken, ...(refreshToken ? { refresh: refreshToken } : {}) }
    : { ...authObj, type: 'api', key: accessToken };

  const { account, providerId: linkedProviderId } = oauthManager.upsertExternalPluginAccount({
    oauthProviderId: `magpie:${bundle.providerId}`,
    providerDisplayName: bundle.summary.name,
    providerBaseUrl: bundle.summary.baseUrl,
    apiFormat: bundle.summary.apiFormat,
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAtMs ? { expiresAtMs } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(planType ? { planType } : {}),
    defaultModels: bundle.summary.staticModels,
  });

  return { account, linkedProviderId, storedPayload };
}

export function completedAuthResult(finalized: { account: OAuthAccountSummary; linkedProviderId: string }) {
  return {
    ok: true,
    status: 'completed',
    account: finalized.account,
    providerId: finalized.linkedProviderId,
  };
}

interface AuthContext {
  pendingSessions: Map<string, PendingAuthSession>;
  ensureProviderLoaded(providerId: string): Promise<RawPluginHookBundle>;
  finalizeAuthSuccess(
    bundle: RawPluginHookBundle,
    authObj: Record<string, unknown>,
  ): Promise<{ account: OAuthAccountSummary; linkedProviderId: string }>;
}

// Launch the callback synchronously with returning the pending result. Another
// promise boundary here could let an automatic callback outrun cancellation.
export function startPendingAuth(
  ctx: Pick<AuthContext, 'pendingSessions' | 'finalizeAuthSuccess'>,
  bundle: RawPluginHookBundle,
  authRes: Record<string, unknown>,
  abortController: AbortController,
): Record<string, unknown> {
  const mode: 'auto' | 'code' = authRes.method === 'code' ? 'code' : 'auto';
  const url = typeof authRes.url === 'string' ? authRes.url : '';
  const instructions = typeof authRes.instructions === 'string' ? authRes.instructions : '';
  const callbackFn =
    typeof authRes.callback === 'function'
      ? (authRes.callback as PendingAuthSession['callbackFn'])
      : null;
  if (!callbackFn) {
    throw badRequest('Plugin authorize() did not return a callback function');
  }

  const nowMs = Date.now();
  prunePendingSessions(ctx.pendingSessions, nowMs, MAX_PENDING_SESSIONS - 1);

  const sessionId = `mps_${uuid().slice(0, 16)}`;
  const session: PendingAuthSession = {
    sessionId,
    providerId: bundle.providerId,
    packageName: bundle.packageName,
    mode,
    url,
    instructions,
    status: 'pending',
    error: null,
    account: null,
    linkedProviderId: null,
    abortController,
    callbackFn,
    createdAtMs: nowMs,
  };
  ctx.pendingSessions.set(sessionId, session);

  if (mode === 'auto') {
    void (async () => {
      try {
        const cbRes = await session.callbackFn(undefined, { signal: session.abortController.signal });
        if (session.status !== 'pending') return;
        if (!cbRes || cbRes.type !== 'success') {
          session.status = 'error';
          session.error = String(cbRes?.error || 'Authorization failed');
          session.finishedAtMs = Date.now();
          return;
        }
        const finalized = await ctx.finalizeAuthSuccess(bundle, cbRes);
        if (session.status !== 'pending') return;
        session.account = finalized.account;
        session.linkedProviderId = finalized.linkedProviderId;
        session.status = 'completed';
        session.finishedAtMs = Date.now();
      } catch (err) {
        if (session.status === 'pending') {
          session.status = 'error';
          session.error = err instanceof Error ? err.message : String(err);
          session.finishedAtMs = Date.now();
        }
      }
    })();
  }

  return {
    ok: true,
    sessionId,
    status: 'pending',
    mode,
    url,
    instructions,
  };
}

export function getAuthSession(pendingSessions: Map<string, PendingAuthSession>, sessionId: string): Record<string, unknown> {
  prunePendingSessions(pendingSessions);
  const s = pendingSessions.get(sessionId);
  if (!s) throw notFound(`Magpie auth session not found: ${sessionId}`);
  return {
    ok: true,
    sessionId: s.sessionId,
    providerId: s.providerId,
    status: s.status,
    mode: s.mode,
    url: s.url,
    instructions: s.instructions,
    error: s.error,
    account: s.account,
    linkedProviderId: s.linkedProviderId,
  };
}

export async function completeAuth(ctx: AuthContext, sessionId: string, code: string): Promise<Record<string, unknown>> {
  prunePendingSessions(ctx.pendingSessions);
  const s = ctx.pendingSessions.get(sessionId);
  if (!s) throw notFound(`Magpie auth session not found: ${sessionId}`);
  if (s.status === 'completed') {
    return {
      ok: true,
      status: 'completed',
      account: s.account,
      providerId: s.linkedProviderId,
    };
  }
  const bundle = await ctx.ensureProviderLoaded(s.providerId);
  try {
    const cbRes = await s.callbackFn(code ?? '', { signal: s.abortController.signal });
    if (!cbRes || cbRes.type !== 'success') {
      s.status = 'error';
      s.error = String(cbRes?.error || 'Authorization failed');
      s.finishedAtMs = Date.now();
      throw badRequest(s.error);
    }
    const finalized = await ctx.finalizeAuthSuccess(bundle, cbRes);
    s.account = finalized.account;
    s.linkedProviderId = finalized.linkedProviderId;
    s.status = 'completed';
    s.finishedAtMs = Date.now();
    return completedAuthResult(finalized);
  } catch (err) {
    s.status = 'error';
    s.error = err instanceof Error ? err.message : String(err);
    s.finishedAtMs = Date.now();
    throw err;
  }
}

export function cancelAuthSession(pendingSessions: Map<string, PendingAuthSession>, sessionId: string): { ok: true } {
  const s = pendingSessions.get(sessionId);
  if (s) {
    s.status = 'cancelled';
    s.finishedAtMs = Date.now();
    s.abortController.abort();
    pendingSessions.delete(sessionId);
  }
  return { ok: true };
}
