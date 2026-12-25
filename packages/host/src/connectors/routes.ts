import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CuaRelay } from '../kernel/cua-relay.js';
import { badRequest, notFound, readJson, sendJson } from '../util/http.js';
import type { ConnectorsManager } from './manager.js';
import type { OAuthPkceManager } from './oauth.js';

export interface ConnectorRouteContext {
  oauth?: OAuthPkceManager;
  userId?: string;
  origin?: string;
}

export async function handleConnectorRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  subPath: string,
  connectors: ConnectorsManager,
  cuaRelay: CuaRelay,
  ctx: ConnectorRouteContext = {},
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();

  if (subPath === '' || subPath === '/') {
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        connectors: connectors.listInstalled(),
        catalog: connectors.listCatalog(),
        cua: {
          ...connectors.getCuaCatalogMetadata(),
          enabled: cuaRelay.isCuaPluginEnabled(),
          computers: cuaRelay.listComputers(),
        },
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const installed = connectors.installConnector(body as Parameters<ConnectorsManager['installConnector']>[0]);
      sendJson(res, 201, { ok: true, connector: installed });
      return true;
    }
  }

  if (subPath === '/catalog' && method === 'GET') {
    const category = url.searchParams.get('category') ?? undefined;
    const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? undefined;
    sendJson(res, 200, {
      ok: true,
      items: connectors.listCatalog(category, query),
      categories: ['local', 'office', 'comm', 'dev', 'data', 'sales', 'finance', 'design', 'custom'],
    });
    return true;
  }

  if (subPath === '/export' && method === 'GET') {
    sendJson(res, 200, connectors.exportPackage());
    return true;
  }

  if (subPath === '/import' && method === 'POST') {
    const body = await readJson(req, 512 * 1024);
    sendJson(res, 200, connectors.importPackage(body));
    return true;
  }

  // /:id/authorize
  const authorizeMatch = /^\/([^/]+)\/authorize$/.exec(subPath);
  if (authorizeMatch && method === 'POST') {
    const connId = decodeURIComponent(authorizeMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    let connector = connectors.getConnector(connId);
    if (!connector) {
      const cat = connectors.listCatalog().find((c) => c.id === connId || c.slug === connId);
      if (!cat) throw notFound(`connector not found: ${connId}`);
      connector = connectors.installConnector({ catalogId: cat.id });
    }
    if (body.mode === 'demo') {
      const account = connectors.addAccount(connector.id, {
        label: typeof body.label === 'string' ? body.label : undefined,
        demo: true,
        setDefault: true,
      });
      sendJson(res, 200, { ok: true, connectorId: connector.id, account });
      return true;
    }
    if (!ctx.oauth || !ctx.userId) {
      throw badRequest('OAuth PKCE manager is unavailable on this host');
    }
    const envPrefix = `ROKBOT_OAUTH_${connector.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
    const rawAuthUrl = typeof body.authorizeUrl === 'string' ? body.authorizeUrl.trim() : '';
    const rawClientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    const rawTokenUrl = typeof body.tokenUrl === 'string' ? body.tokenUrl.trim() : '';
    const authorizeUrl = rawAuthUrl || (process.env[`${envPrefix}_AUTHORIZE_URL`] ?? '').trim();
    const clientId = rawClientId || (process.env[`${envPrefix}_CLIENT_ID`] ?? '').trim();
    const tokenUrlRaw = rawTokenUrl || (process.env[`${envPrefix}_TOKEN_URL`] ?? '').trim();
    const origin = ctx.origin?.replace(/\/+$/, '') || `http://${url.host}`;
    const redirectUri = String(body.redirectUri ?? `${origin}/oauth/callback`).trim();
    const scopes = Array.isArray(body.scopes)
      ? body.scopes.map(String)
      : Array.isArray(connector.scopes) && connector.scopes.length > 0
        ? connector.scopes.map(String)
        : undefined;
    if (!authorizeUrl || !clientId) {
      throw badRequest('authorizeUrl and clientId are required to start OAuth authorization');
    }
    const started = ctx.oauth.startAuthorization({
      userId: ctx.userId,
      connectorId: connector.id,
      authorizeUrl,
      ...(tokenUrlRaw ? { tokenUrl: tokenUrlRaw } : {}),
      clientId,
      redirectUri,
      scopes,
    });
    sendJson(res, 200, {
      ok: true,
      connectorId: connector.id,
      state: started.state,
      codeChallenge: started.codeChallenge,
      codeChallengeMethod: started.codeChallengeMethod,
      authorizeUrl: started.authorizeUrl,
      authUrl: started.authorizeUrl,
      url: started.authorizeUrl,
    });
    return true;
  }

  // /:id/accounts/:accountId
  const acctItemMatch = /^\/([^/]+)\/accounts\/([^/]+)$/.exec(subPath);
  if (acctItemMatch) {
    const connId = decodeURIComponent(acctItemMatch[1]!);
    const acctId = decodeURIComponent(acctItemMatch[2]!);
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      let updated = connectors.listAccounts(connId).find((a) => a.id === acctId);
      if (!updated) throw notFound(`account not found: ${acctId}`);
      if (typeof body.label === 'string') {
        updated = connectors.renameAccount(connId, acctId, body.label);
      }
      if (body.isDefault === true || body.active === true) {
        updated = connectors.setActiveAccount(connId, acctId);
      }
      sendJson(res, 200, { ok: true, account: updated });
      return true;
    }
    if (method === 'DELETE') {
      connectors.removeAccount(connId, acctId);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  // /:id/accounts
  const acctListMatch = /^\/([^/]+)\/accounts$/.exec(subPath);
  if (acctListMatch) {
    const connId = decodeURIComponent(acctListMatch[1]!);
    if (method === 'GET') {
      if (!connectors.getConnector(connId)) throw notFound(`connector not found: ${connId}`);
      sendJson(res, 200, { ok: true, accounts: connectors.listAccounts(connId) });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const account = connectors.addAccount(connId, body as Parameters<ConnectorsManager['addAccount']>[1]);
      sendJson(res, 201, { ok: true, account });
      return true;
    }
  }

  // /:id/tools/:tool/toggle
  const toolToggleMatch = /^\/([^/]+)\/tools\/([^/]+)\/toggle$/.exec(subPath);
  if (toolToggleMatch && method === 'POST') {
    const connId = decodeURIComponent(toolToggleMatch[1]!);
    const toolName = decodeURIComponent(toolToggleMatch[2]!);
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const disabled = body.disabled !== undefined ? Boolean(body.disabled) : body.enabled === false;
    const connector = connectors.toggleToolDisabled(connId, toolName, disabled);
    sendJson(res, 200, { ok: true, connector });
    return true;
  }

  // /:id/test
  const testMatch = /^\/([^/]+)\/test$/.exec(subPath);
  if (testMatch && method === 'POST') {
    const connId = decodeURIComponent(testMatch[1]!);
    await readJson(req, 16 * 1024);
    const result = await connectors.testConnector(connId);
    sendJson(res, 200, result);
    return true;
  }

  // /:id/export
  const exportOneMatch = /^\/([^/]+)\/export$/.exec(subPath);
  if (exportOneMatch && method === 'GET') {
    const connId = decodeURIComponent(exportOneMatch[1]!);
    if (!connectors.getConnector(connId)) throw notFound(`connector not found: ${connId}`);
    sendJson(res, 200, connectors.exportPackage(connId));
    return true;
  }

  // /accounts (aggregate across connectors) — must precede /:id
  if (subPath === '/accounts' && method === 'GET') {
    const accounts = connectors.listInstalled().flatMap((conn) =>
      conn.accounts.map((a) => ({ ...a, connectorId: conn.id, connectorName: conn.name })),
    );
    sendJson(res, 200, { ok: true, accounts });
    return true;
  }

  // /:id
  const singleMatch = /^\/([^/]+)$/.exec(subPath);
  if (singleMatch) {
    const connId = decodeURIComponent(singleMatch[1]!);
    if (method === 'GET') {
      const connector = connectors.getConnector(connId);
      if (!connector) throw notFound(`connector not found: ${connId}`);
      sendJson(res, 200, { ok: true, connector });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const connector = connectors.updateConnector(
        connId,
        body as Parameters<ConnectorsManager['updateConnector']>[1],
      );
      sendJson(res, 200, { ok: true, connector });
      return true;
    }
    if (method === 'DELETE') {
      const deleted = connectors.deleteConnector(connId);
      if (!deleted) throw notFound(`connector not found: ${connId}`);
      sendJson(res, 200, { ok: true, id: connId });
      return true;
    }
    throw badRequest(`unsupported method ${method} on ${url.pathname}`);
  }

  return false;
}
