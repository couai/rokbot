import { escapeHtml } from '../../kernel/oauth-providers.js';
import { buildOAuthPostMessageScript, resolveAllowedOAuthOpenerOrigins } from '../../kernel/oauth/loopback.js';
import { HttpError, sendJson } from '../../util/http.js';
import type { RequestContext } from './context.js';

export async function handleOAuthCallback(ctx: RequestContext): Promise<void> {
  const { req, res, url, services, publicOrigin } = ctx;
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';
  const connectedAccountId =
    url.searchParams.get('connectedAccountId') ??
    url.searchParams.get('connected_account_id') ??
    undefined;
  const oauthErr = url.searchParams.get('error') ?? '';
  const oauthErrDesc = url.searchParams.get('error_description') ?? '';
  let stateRedirectUri: string | null = null;
  if (state) {
    try {
      const row = services.db.db
        .prepare('SELECT redirect_uri FROM model_oauth_sessions WHERE state = ?')
        .get(state) as { redirect_uri: string | null } | undefined;
      stateRedirectUri = row?.redirect_uri ?? null;
    } catch {
      // ignore non-model or missing table lookup
    }
  }
  const allowedOpenerOrigins = resolveAllowedOAuthOpenerOrigins({
    db: services.db,
    requestOrigin: url.origin,
    publicOrigin,
    reqHeaders: req.headers,
    queryOrigin: url.searchParams.get('origin') ?? url.searchParams.get('openerOrigin'),
    stateRedirectUri,
  });
  const renderOAuthHtml = (opts: {
    statusCode: number;
    ok: boolean;
    title: string;
    detail: string;
    providerLabel?: string;
    postMessageType: 'rokbot-model-oauth-callback' | 'rokbot-oauth-callback';
    postMessageExtra?: Record<string, unknown>;
    deepLinkUrl?: string;
    autoDeepLink?: boolean;
  }) => {
    const safeTitle = escapeHtml(opts.title);
    const safeDetail = escapeHtml(opts.detail);
    const safeProvider = escapeHtml(opts.providerLabel ?? '');
    const safeDeepLink = opts.deepLinkUrl ? escapeHtml(opts.deepLinkUrl) : '';
    const safeDeepLinkJs = opts.deepLinkUrl
      ? JSON.stringify(opts.deepLinkUrl).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
      : 'null';
    const payload = JSON.stringify({
      type: opts.postMessageType,
      ok: opts.ok,
      ...(opts.postMessageExtra ?? {}),
    })
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');
    const scriptBody = buildOAuthPostMessageScript({
      payloadJs: payload,
      allowedOrigins: allowedOpenerOrigins,
      deepLinkJs: safeDeepLinkJs,
      autoDeepLink: Boolean(opts.autoDeepLink),
    });
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${safeTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #FCFCFC; color: #141414; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { max-width: 420px; width: 100%; background: #FFF; border: 1px solid #E5E5EA; border-radius: 18px; padding: 28px 24px; text-align: center; box-shadow: 0 14px 40px rgba(0,0,0,0.08); }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-bottom: 12px; background: ${opts.ok ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.12)'}; color: ${opts.ok ? '#16A34A' : '#DC2626'}; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; color: #6E6E73; margin: 0 0 18px; word-break: break-word; }
  .actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; }
  button, a.btn { border: 0; background: #141414; color: #FFF; padding: 9px 18px; border-radius: 999px; font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
  a.btn-secondary { background: #F2F2F7; color: #141414; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${opts.ok ? 'Connected' : 'Authorization Failed'}</div>
    <h1>${safeTitle}</h1>
    ${safeProvider ? `<p>${safeProvider}</p>` : ''}
    <p>${safeDetail}</p>
    <div class="actions">
      ${safeDeepLink ? `<a class="btn btn-secondary" href="${safeDeepLink}">Open RokBot App</a>` : ''}
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
  </div>
  <script>
    ${scriptBody}
  </script>
</body>
</html>`;
    res.writeHead(opts.statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(html);
  };

  if (services.modelOAuth.isModelOAuthState(state)) {
    try {
      const result = await services.modelOAuth.completeCallbackOrManual({
        callbackUrl: url.toString(),
        state,
        code,
      });
      services.hotReloadConfig('models');
      renderOAuthHtml({
        statusCode: 200,
        ok: true,
        title: 'Model OAuth Connected',
        detail: `Account "${result.account.accountLabel}" is now linked to provider ${result.providerId}. You can close this window.`,
        providerLabel: result.oauthProviderId,
        postMessageType: 'rokbot-model-oauth-callback',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const st = err instanceof HttpError ? err.status : 400;
      renderOAuthHtml({
        statusCode: st,
        ok: false,
        title: 'Model OAuth Error',
        detail: msg,
        postMessageType: 'rokbot-model-oauth-callback',
        postMessageExtra: { error: msg },
      });
    }
    return;
  }

  const pendingMeta = state ? services.oauth.getPendingStateMeta(state) : null;
  const acceptHeader = String(req.headers.accept ?? '').toLowerCase();
  const prefersJson = acceptHeader.includes('application/json') && !acceptHeader.includes('text/html');
  if (oauthErr) {
    const detail = oauthErrDesc ? `${oauthErr}: ${oauthErrDesc}` : oauthErr;
    if (state) services.oauth.recordFailedCallback(state, detail);
    if (prefersJson) {
      sendJson(res, 400, { ok: false, error: oauthErr, ...(oauthErrDesc ? { errorDescription: oauthErrDesc } : {}) });
      return;
    }
    const dl = `rokbot://oauth/callback?error=${encodeURIComponent(oauthErr)}${state ? `&state=${encodeURIComponent(state)}` : ''}`;
    renderOAuthHtml({
      statusCode: 400,
      ok: false,
      title: 'Connector OAuth Error',
      detail,
      postMessageType: 'rokbot-oauth-callback',
      postMessageExtra: { state, error: detail, status: 'error' },
      deepLinkUrl: dl,
      autoDeepLink: pendingMeta?.returnTo === 'client',
    });
    return;
  }

  const label = url.searchParams.get('label') ?? undefined;
  try {
    const result = await services.oauth.completeCallback({
      state,
      code,
      label,
      connectedAccountId,
    });
    if (prefersJson) {
      sendJson(res, 200, result);
      return;
    }
    const dl = `rokbot://oauth/callback?connectorId=${encodeURIComponent(result.connectorId)}&accountId=${encodeURIComponent(result.accountId)}&state=${encodeURIComponent(state)}&status=success`;
    renderOAuthHtml({
      statusCode: 200,
      ok: true,
      title: 'Connector Connected',
      detail: `Connector "${result.connectorId}" is now authorized (account ${result.accountId}). You can close this window.`,
      providerLabel: result.connectorId,
      postMessageType: 'rokbot-oauth-callback',
      postMessageExtra: {
        connectorId: result.connectorId,
        accountId: result.accountId,
        state,
        status: 'success',
      },
      deepLinkUrl: dl,
      autoDeepLink: result.returnTo === 'client',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (state) services.oauth.recordFailedCallback(state, msg);
    if (prefersJson) throw err;
    const st = err instanceof HttpError ? err.status : 400;
    renderOAuthHtml({
      statusCode: st,
      ok: false,
      title: 'Connector OAuth Error',
      detail: msg,
      postMessageType: 'rokbot-oauth-callback',
      postMessageExtra: { state, error: msg, status: 'error' },
    });
  }
}
