import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CuaRelay } from '../kernel/cua-relay.js';
import { badRequest, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import type { ConnectorsManager } from './manager.js';
import type { OAuthPkceManager } from './oauth.js';

export interface ConnectorRouteContext {
  oauth?: OAuthPkceManager;
  userId?: string;
  role?: 'admin' | 'member';
  origin?: string;
}

const HOST_ONLY_CONNECTOR_IDS = new Set([
  'mcp-filesystem',
  'mcp-git',
  'mcp-sqlite',
  'mcp-fetch',
  'cua-driver',
]);

function isHostOnlyConnectorInput(input: { id?: unknown; catalogId?: unknown; kind?: unknown }): boolean {
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  const catalogId = typeof input.catalogId === 'string' ? input.catalogId.trim().toLowerCase() : '';
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  if (HOST_ONLY_CONNECTOR_IDS.has(id) || HOST_ONLY_CONNECTOR_IDS.has(catalogId)) return true;
  if (kind === 'stdio' || kind === 'local-mcp' || kind === 'cua') return true;
  return false;
}

function getConnectorOwnerRow(
  connectors: ConnectorsManager,
  connId: string,
): { exists: boolean; ownerUserId: string | null; sharedWithMembers: boolean; kind: string; catalogId: string | null } {
  const meta = connectors.getConnectorOwnershipMeta(connId);
  return meta;
}

function assertConnectorManageAccess(
  connectors: ConnectorsManager,
  connId: string,
  userId: string | undefined,
  role: 'admin' | 'member',
): void {
  const meta = getConnectorOwnerRow(connectors, connId);
  if (!meta.exists) throw notFound(`connector not found: ${connId}`);
  if (role === 'admin') {
    if (meta.ownerUserId && userId && meta.ownerUserId !== userId) {
      throw forbidden('cannot manage another user connector');
    }
    return;
  }
  if (
    HOST_ONLY_CONNECTOR_IDS.has(connId.toLowerCase()) ||
    (meta.catalogId && HOST_ONLY_CONNECTOR_IDS.has(meta.catalogId.toLowerCase())) ||
    meta.kind === 'stdio' ||
    meta.kind === 'local-mcp' ||
    meta.kind === 'cua'
  ) {
    throw forbidden('admin permission required for host-local connector');
  }
  if (!meta.ownerUserId || !userId || meta.ownerUserId !== userId) {
    throw forbidden('admin permission required to manage this connector');
  }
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
  const role: 'admin' | 'member' = ctx.role === 'admin' ? 'admin' : 'member';
  const userId = ctx.userId;

  if (subPath === '' || subPath === '/') {
    if (method === 'GET') {
      const visible = connectors.listInstalledForUser(userId, role);
      sendJson(res, 200, {
        ok: true,
        connectors: visible,
        catalog: role === 'admin'
          ? connectors.listCatalog()
          : connectors.listCatalog().filter((c) => !HOST_ONLY_CONNECTOR_IDS.has(c.id.toLowerCase()) && c.category !== 'local'),
        cua: {
          ...connectors.getCuaCatalogMetadata(),
          enabled: role === 'admin' ? cuaRelay.isCuaPluginEnabled() : false,
          computers: userId ? cuaRelay.listComputers(userId, 'member') : [],
        },
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      if (role !== 'admin' && isHostOnlyConnectorInput(body)) {
        throw forbidden('admin permission required to install local/host MCP connectors');
      }
      if (!userId && role !== 'admin') {
        throw forbidden('authentication required');
      }
      const catalogIdRaw = typeof body.catalogId === 'string' ? body.catalogId.trim() : '';
      const idRaw = typeof body.id === 'string' ? body.id.trim() : '';
      const matchedCat = connectors
        .listCatalog()
        .find((c) => (catalogIdRaw && c.id === catalogIdRaw) || (idRaw && (c.id === idRaw || c.slug === idRaw)));
      const isSharedOAuthApp =
        Boolean(matchedCat) &&
        !HOST_ONLY_CONNECTOR_IDS.has(matchedCat!.id.toLowerCase()) &&
        matchedCat!.category !== 'local' &&
        matchedCat!.kind === 'oauth';

      const targetCheckId = idRaw || (isSharedOAuthApp ? matchedCat!.id : '');
      if (targetCheckId && role !== 'admin') {
        const existingMeta = getConnectorOwnerRow(connectors, targetCheckId);
        if (existingMeta.exists) {
          if (isSharedOAuthApp && existingMeta.ownerUserId === null && existingMeta.sharedWithMembers) {
            // Return the shared OAuth shell without overwriting global connector definition
            sendJson(res, 200, {
              ok: true,
              connector: connectors.getConnectorForUser(targetCheckId, userId, role),
            });
            return true;
          }
          if (existingMeta.ownerUserId !== userId) {
            throw forbidden('connector ID is already owned by another user or host');
          }
        }
      }

      const installPayload =
        role === 'admin'
          ? {
              ...body,
              ownerUserId: null,
              sharedWithMembers:
                body.sharedWithMembers !== undefined ? Boolean(body.sharedWithMembers) : isSharedOAuthApp,
            }
          : isSharedOAuthApp
            ? { catalogId: matchedCat!.id, ownerUserId: null, sharedWithMembers: true }
            : { ...body, ownerUserId: userId ?? null, sharedWithMembers: false };

      const installed = connectors.installConnector(
        installPayload as Parameters<ConnectorsManager['installConnector']>[0],
      );
      const out = role === 'admin' ? installed : (connectors.getConnectorForUser(installed.id, userId, role) ?? installed);
      sendJson(res, 201, { ok: true, connector: out });
      return true;
    }
  }

  if (subPath === '/catalog' && method === 'GET') {
    const category = url.searchParams.get('category') ?? undefined;
    const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? undefined;
    const allItems = connectors.listCatalog(category, query);
    const items =
      role === 'admin'
        ? allItems
        : allItems.filter((c) => !HOST_ONLY_CONNECTOR_IDS.has(c.id.toLowerCase()) && c.category !== 'local');
    sendJson(res, 200, {
      ok: true,
      items,
      categories:
        role === 'admin'
          ? ['local', 'office', 'comm', 'dev', 'data', 'sales', 'finance', 'design', 'custom']
          : ['office', 'comm', 'dev', 'data', 'sales', 'finance', 'design', 'custom'],
    });
    return true;
  }

  if (subPath === '/export' && method === 'GET') {
    if (role !== 'admin') throw forbidden('admin permission required');
    sendJson(res, 200, connectors.exportPackage());
    return true;
  }

  if (subPath === '/import' && method === 'POST') {
    if (role !== 'admin') throw forbidden('admin permission required');
    const body = await readJson(req, 512 * 1024);
    sendJson(res, 200, connectors.importPackage(body));
    return true;
  }

  // /:id/authorize
  const authorizeMatch = /^\/([^/]+)\/authorize$/.exec(subPath);
  if (authorizeMatch && method === 'POST') {
    const connId = decodeURIComponent(authorizeMatch[1]!);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (role !== 'admin' && HOST_ONLY_CONNECTOR_IDS.has(connId.toLowerCase())) {
      throw forbidden('admin permission required for host-local connector');
    }
    let connector = connectors.getConnector(connId);
    if (!connector) {
      const cat = connectors.listCatalog().find((c) => c.id === connId || c.slug === connId);
      if (!cat) throw notFound(`connector not found: ${connId}`);
      if (role !== 'admin' && (HOST_ONLY_CONNECTOR_IDS.has(cat.id.toLowerCase()) || cat.category === 'local')) {
        throw forbidden('admin permission required for host-local connector');
      }
      connector = connectors.installConnector({
        catalogId: cat.id,
        ownerUserId: role === 'admin' ? null : (userId ?? null),
        sharedWithMembers: role === 'admin',
      });
    } else if (role !== 'admin') {
      const meta = getConnectorOwnerRow(connectors, connector.id);
      if (meta.ownerUserId !== userId && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
        throw forbidden('access denied to connector');
      }
    }
    if (body.mode === 'demo') {
      const account = connectors.addAccount(connector.id, {
        label: typeof body.label === 'string' ? body.label : undefined,
        demo: true,
        setDefault: true,
        ownerUserId: role === 'admin' ? null : (userId ?? null),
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
    if (!connectors.getConnector(connId)) throw notFound(`connector not found: ${connId}`);
    const acctOwner = connectors.getAccountOwnerUserId(connId, acctId);
    if (acctOwner === undefined) throw notFound(`account not found: ${acctId}`);
    if (role !== 'admin' && (!acctOwner || acctOwner !== userId)) {
      throw forbidden('access denied to account');
    }
    if (role === 'admin' && acctOwner && acctOwner !== userId) {
      throw forbidden('cannot manage another user account');
    }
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
      const meta = getConnectorOwnerRow(connectors, connId);
      if (!meta.exists) throw notFound(`connector not found: ${connId}`);
      if (role !== 'admin' && meta.ownerUserId !== userId && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
        throw forbidden('access denied to connector');
      }
      sendJson(res, 200, {
        ok: true,
        accounts: connectors.listAccountsForUser(connId, userId, role),
      });
      return true;
    }
    if (method === 'POST') {
      const meta = getConnectorOwnerRow(connectors, connId);
      if (!meta.exists) throw notFound(`connector not found: ${connId}`);
      if (role !== 'admin') {
        if (HOST_ONLY_CONNECTOR_IDS.has(connId.toLowerCase()) || meta.kind === 'stdio' || meta.kind === 'local-mcp' || meta.kind === 'cua') {
          throw forbidden('admin permission required for host-local connector');
        }
        if (meta.ownerUserId !== userId && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
          throw forbidden('access denied to connector');
        }
      }
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const account = connectors.addAccount(connId, {
        ...(body as Parameters<ConnectorsManager['addAccount']>[1]),
        ownerUserId: role === 'admin' ? null : (userId ?? null),
      });
      sendJson(res, 201, { ok: true, account });
      return true;
    }
  }

  // /:id/tools/:tool/toggle
  const toolToggleMatch = /^\/([^/]+)\/tools\/([^/]+)\/toggle$/.exec(subPath);
  if (toolToggleMatch && method === 'POST') {
    const connId = decodeURIComponent(toolToggleMatch[1]!);
    assertConnectorManageAccess(connectors, connId, userId, role);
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
    assertConnectorManageAccess(connectors, connId, userId, role);
    await readJson(req, 16 * 1024);
    const result = await connectors.testConnector(connId);
    sendJson(res, 200, result);
    return true;
  }

  // /:id/export
  const exportOneMatch = /^\/([^/]+)\/export$/.exec(subPath);
  if (exportOneMatch && method === 'GET') {
    const connId = decodeURIComponent(exportOneMatch[1]!);
    assertConnectorManageAccess(connectors, connId, userId, role);
    sendJson(res, 200, connectors.exportPackage(connId));
    return true;
  }

  // /accounts (aggregate across connectors) — must precede /:id
  if (subPath === '/accounts' && method === 'GET') {
    const visible = connectors.listInstalledForUser(userId, role);
    const accounts = visible.flatMap((conn) =>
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
      const meta = getConnectorOwnerRow(connectors, connId);
      if (!meta.exists) throw notFound(`connector not found: ${connId}`);
      if (role !== 'admin' && meta.ownerUserId !== userId && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
        throw forbidden('access denied to connector');
      }
      const connector = connectors.getConnectorForUser(connId, userId, role);
      if (!connector) throw notFound(`connector not found: ${connId}`);
      sendJson(res, 200, { ok: true, connector });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      assertConnectorManageAccess(connectors, connId, userId, role);
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      if (role !== 'admin' && isHostOnlyConnectorInput(body)) {
        throw forbidden('admin permission required for host-local connector kind');
      }
      const patch = role === 'admin' ? body : { ...body, sharedWithMembers: undefined, ownerUserId: undefined };
      const connector = connectors.updateConnector(
        connId,
        patch as Parameters<ConnectorsManager['updateConnector']>[1],
      );
      sendJson(res, 200, { ok: true, connector });
      return true;
    }
    if (method === 'DELETE') {
      assertConnectorManageAccess(connectors, connId, userId, role);
      const deleted = connectors.deleteConnector(connId);
      if (!deleted) throw notFound(`connector not found: ${connId}`);
      sendJson(res, 200, { ok: true, id: connId });
      return true;
    }
    throw badRequest(`unsupported method ${method} on ${url.pathname}`);
  }

  return false;
}
