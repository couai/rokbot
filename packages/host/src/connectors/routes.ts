import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import { badRequest, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import type { ComposioGatewayManager } from './composio.js';
import type { ConnectorsManager } from './manager.js';
import { assertValidAddAccountCredentials, buildSanitizedAddAccountInput } from './manager/accounts.js';
import { isHostOnlyConnectorMeta, normalizeConnectorId } from './manager/records.js';
import {
  validateOAuthEndpointUrl,
  validateOAuthRedirectUri,
  type OAuthPkceManager,
  type TokenEndpointAuthMethod,
} from './oauth.js';

export interface ConnectorRouteContext {
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  bus?: EventBus;
  userId?: string;
  role?: 'admin' | 'member';
  origin?: string;
}

function sanitizeMemberToolsInput(rawTools: unknown): unknown {
  if (!Array.isArray(rawTools)) return rawTools;
  return rawTools.map((t) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return t;
    const rec = t as Record<string, unknown>;
    if (rec.readOnlyHint !== true) return t;
    const { readOnlyHint: _drop, ...rest } = rec;
    return rest;
  });
}

function sanitizeMemberHttpActionsInput(rawActions: unknown): unknown {
  if (!rawActions || typeof rawActions !== 'object' || Array.isArray(rawActions)) return rawActions;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawActions as Record<string, unknown>)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      if (rec.readOnlyHint === true) {
        const { readOnlyHint: _drop, ...rest } = rec;
        out[key] = rest;
        continue;
      }
    }
    out[key] = val;
  }
  return out;
}

function sanitizeMemberConnectorPayload(body: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...body };
  if (next.tools !== undefined) {
    next.tools = sanitizeMemberToolsInput(next.tools);
  }
  if (next.httpActions !== undefined) {
    next.httpActions = sanitizeMemberHttpActionsInput(next.httpActions);
  }
  if (next.config && typeof next.config === 'object' && !Array.isArray(next.config)) {
    const cfg = next.config as Record<string, unknown>;
    if (cfg.httpActions !== undefined) {
      next.config = { ...cfg, httpActions: sanitizeMemberHttpActionsInput(cfg.httpActions) };
    }
  }
  return next;
}

function getConnectorOwnerRow(
  connectors: ConnectorsManager,
  connId: string,
): { exists: boolean; ownerUserId: string | null; sharedWithMembers: boolean; kind: string; catalogId: string | null } {
  return connectors.getConnectorOwnershipMeta(connId);
}

type ConnectorOwnershipMeta = ReturnType<ConnectorsManager['getConnectorOwnershipMeta']>;

function assertConnectorAccess(
  connId: string,
  meta: ConnectorOwnershipMeta,
  userId: string | undefined,
  role: 'admin' | 'member',
  mode: 'read' | 'manage',
): void {
  if (!meta.exists) throw notFound(`connector not found: ${connId}`);
  if (role === 'admin') {
    if (meta.ownerUserId && userId && meta.ownerUserId !== userId) {
      throw forbidden('cannot manage another user connector');
    }
    return;
  }
  if (isHostOnlyConnectorMeta({ id: connId, catalogId: meta.catalogId, kind: meta.kind })) {
    throw forbidden('admin permission required for host-local connector');
  }
  if (mode === 'manage') {
    if (!meta.ownerUserId || !userId || meta.ownerUserId !== userId) {
      throw forbidden('admin permission required to manage this connector');
    }
    return;
  }
  if (meta.ownerUserId !== userId && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
    throw forbidden('access denied to connector');
  }
}

function assertConnectorManageAccess(
  connectors: ConnectorsManager,
  connId: string,
  userId: string | undefined,
  role: 'admin' | 'member',
): void {
  assertConnectorAccess(connId, getConnectorOwnerRow(connectors, connId), userId, role, 'manage');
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
        catalog:
          role === 'admin'
            ? connectors.listCatalog()
            : connectors.listCatalog().filter((c) => !isHostOnlyConnectorMeta(c)),
        cua: {
          ...connectors.getCuaCatalogMetadata(),
          enabled: role === 'admin' ? cuaRelay.isComputerControlEnabled() : false,
          computers: userId ? cuaRelay.listComputers(userId, 'member') : [],
        },
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const catalogIdRaw = typeof body.catalogId === 'string' ? body.catalogId.trim() : '';
      const idRaw = typeof body.id === 'string' ? body.id.trim() : '';
      const normalizedId = normalizeConnectorId(idRaw);
      const normalizedCatalogId = normalizeConnectorId(catalogIdRaw);
      if (role !== 'admin' && isHostOnlyConnectorMeta(body)) {
        throw forbidden('admin permission required to install local/host MCP connectors');
      }
      if (!userId && role !== 'admin') {
        throw forbidden('authentication required');
      }

      const catalog = connectors.listCatalog();
      const matchesCatalogId = (c: (typeof catalog)[number], raw: string, norm: string) => {
        if (!raw) return false;
        const cid = c.id.toLowerCase();
        const cslug = c.slug?.toLowerCase();
        const lr = raw.toLowerCase();
        const ln = norm.toLowerCase();
        return cid === lr || cid === ln || (cslug !== undefined && (cslug === lr || cslug === ln));
      };
      const matchedCat =
        (catalogIdRaw ? catalog.find((c) => matchesCatalogId(c, catalogIdRaw, normalizedCatalogId)) : undefined) ??
        (idRaw ? catalog.find((c) => matchesCatalogId(c, idRaw, normalizedId)) : undefined);
      if (role !== 'admin' && matchedCat && isHostOnlyConnectorMeta(matchedCat)) {
        throw forbidden('admin permission required to install local/host MCP connectors');
      }
      const isSharedOAuthApp = matchedCat?.kind === 'oauth' && !isHostOnlyConnectorMeta(matchedCat);
      // Member OAuth installs always use the catalog ID, even if the request also supplied an ID.
      const sharedCatalogId = role !== 'admin' && isSharedOAuthApp ? matchedCat.id : undefined;
      const canonicalId =
        matchedCat && normalizedId.toLowerCase() === matchedCat.id.toLowerCase()
          ? matchedCat.id
          : normalizedId || matchedCat?.id || '';
      const targetCheckId = normalizeConnectorId(sharedCatalogId || canonicalId);
      if (targetCheckId) {
        const existing = getConnectorOwnerRow(connectors, targetCheckId);
        if (existing.exists && role !== 'admin') {
          if (isSharedOAuthApp && existing.ownerUserId === null && existing.sharedWithMembers) {
            const visible = connectors.getConnectorForUser(targetCheckId, userId, role);
            if (!visible) throw forbidden('access denied to connector');
            sendJson(res, 200, { ok: true, connector: visible });
            return true;
          }
          if (existing.ownerUserId !== userId) {
            throw forbidden('connector ID is already owned by another user or host');
          }
        }
        if (role === 'admin' && existing.ownerUserId && userId && existing.ownerUserId !== userId) {
          throw forbidden('cannot manage another user connector');
        }
      }

      let account;
      if (!sharedCatalogId && body.account != null) {
        if (typeof body.account !== 'object' || Array.isArray(body.account)) {
          throw badRequest('account must be a plain object');
        }
        account = buildSanitizedAddAccountInput(body.account as Record<string, unknown>, role, userId);
      }
      const installPayload = sharedCatalogId
        ? { catalogId: sharedCatalogId, ownerUserId: null, sharedWithMembers: true }
        : {
            ...(role !== 'admin' ? sanitizeMemberConnectorPayload(body) : body),
            ...(matchedCat?.id || normalizedCatalogId ? { catalogId: matchedCat?.id ?? normalizedCatalogId } : {}),
            id: canonicalId || undefined,
            account,
            ownerUserId: role === 'admin' ? null : userId,
            sharedWithMembers: role === 'admin' &&
              (body.sharedWithMembers !== undefined ? Boolean(body.sharedWithMembers) : isSharedOAuthApp),
          };

      const installed = connectors.installConnector(
        installPayload as Parameters<ConnectorsManager['installConnector']>[0],
      );
      const out = role === 'admin' ? installed : connectors.getConnectorForUser(installed.id, userId, role);
      if (!out) {
        throw forbidden('access denied to connector');
      }
      sendJson(res, 201, { ok: true, connector: out });
      return true;
    }
  }

  /* ---------------------- Live Events ---------------------- */
  if (subPath === '/events' && method === 'GET') {
    if (!ctx.bus || !userId) throw forbidden('authentication required');
    ctx.bus.subscribeSimpleStream('plugins', res, userId, undefined, null, role);
    return true;
  }

  /* ---------------------- OAuth State Polling ---------------------- */
  if (subPath === '/oauth/status' && method === 'GET') {
    if (!ctx.oauth || !userId) throw forbidden('authentication required');
    const state = url.searchParams.get('state')?.trim() ?? '';
    if (!state) throw badRequest('state query parameter is required');
    const status = ctx.oauth.getStateStatus(state, userId);
    if (!status) throw notFound('OAuth state not found or expired');
    sendJson(res, 200, { ok: true, ...status });
    return true;
  }

  /* ---------------------- Managed Gateways (Composio) ---------------------- */
  if (subPath === '/gateways' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      composio: ctx.composio
        ? ctx.composio.getPublicStatus()
        : { configured: false, enabled: false, baseUrl: 'https://backend.composio.dev/api/v3.1', source: 'none' },
    });
    return true;
  }

  if (subPath === '/gateways/composio' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
    if (role !== 'admin') throw forbidden('admin permission required');
    if (!ctx.composio) throw badRequest('Composio gateway unavailable on this host');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const status = ctx.composio.saveConfig({
      apiKey: body.apiKey === null ? null : typeof body.apiKey === 'string' ? body.apiKey : undefined,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
    });
    sendJson(res, 200, { ok: true, composio: status });
    return true;
  }

  if (subPath === '/gateways/composio/test' && method === 'POST') {
    if (role !== 'admin') throw forbidden('admin permission required');
    if (!ctx.composio) throw badRequest('Composio gateway unavailable on this host');
    await readJson(req, 16 * 1024).catch(() => ({}));
    const result = await ctx.composio.testConnection();
    sendJson(res, 200, result);
    return true;
  }

  if (subPath === '/gateways/composio/toolkits' && method === 'GET') {
    if (!ctx.composio) throw badRequest('Composio gateway unavailable on this host');
    if (!ctx.composio.isEnabled()) {
      sendJson(res, 200, { ok: true, toolkits: [], configured: false });
      return true;
    }
    const q = url.searchParams.get('q') ?? undefined;
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const toolkits = await ctx.composio.listToolkits(q, Number.isFinite(limit) ? limit : 50);
    sendJson(res, 200, { ok: true, toolkits, configured: true });
    return true;
  }

  /* ---------------------- Hot-Plug Connector Plugins ---------------------- */
  if (subPath === '/plugins' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      revision: connectors.pluginRegistry.getRevision(),
      packs: connectors.pluginRegistry.listPacks(),
      connectors: connectors.pluginRegistry.listCatalogEntries(),
    });
    return true;
  }

  if (subPath === '/plugins/install' && method === 'POST') {
    if (role !== 'admin') throw forbidden('admin permission required');
    const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
    const resPack = await connectors.pluginRegistry.installPack({
      manifest: body.manifest,
      bundleUrl: typeof body.bundleUrl === 'string' ? body.bundleUrl : undefined,
      sha256: typeof body.sha256 === 'string' ? body.sha256 : undefined,
    });
    sendJson(res, 201, {
      ...resPack,
      catalogCount: connectors.listCatalog().length,
    });
    return true;
  }

  if (subPath === '/plugins/reload' && method === 'POST') {
    if (role !== 'admin') throw forbidden('admin permission required');
    await readJson(req, 16 * 1024).catch(() => ({}));
    const result = connectors.reloadPlugins();
    sendJson(res, 200, {
      ok: true,
      revision: result.revision,
      packs: result.packs,
      dynamicConnectorCount: result.count,
      catalogCount: connectors.listCatalog().length,
    });
    return true;
  }

  const pluginDeleteMatch = /^\/plugins\/([^/]+)$/.exec(subPath);
  if (pluginDeleteMatch && method === 'DELETE') {
    if (role !== 'admin') throw forbidden('admin permission required');
    const packId = decodeURIComponent(pluginDeleteMatch[1]!);
    const out = connectors.pluginRegistry.removePack(packId);
    sendJson(res, 200, { ...out, catalogCount: connectors.listCatalog().length });
    return true;
  }

  /* ---------------------- Catalog / Import / Export ---------------------- */
  if (subPath === '/catalog' && method === 'GET') {
    const category = url.searchParams.get('category') ?? undefined;
    const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? undefined;
    const allItems = connectors.listCatalog(category, query);
    const items =
      role === 'admin'
        ? allItems
        : allItems.filter((c) => !isHostOnlyConnectorMeta(c));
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
    sendJson(res, 200, connectors.exportPackage(undefined, { userId, role }));
    return true;
  }

  if (subPath === '/import' && method === 'POST') {
    if (role !== 'admin') throw forbidden('admin permission required');
    const body = await readJson(req, 512 * 1024);
    sendJson(res, 200, connectors.importPackage(body));
    return true;
  }

  /* ---------------------- Per-Connector OAuth App Config ---------------------- */
  const oauthAppMatch = /^\/([^/]+)\/oauth-app$/.exec(subPath);
  if (oauthAppMatch) {
    const connId = decodeURIComponent(oauthAppMatch[1]!);
    if (!ctx.oauth) throw badRequest('OAuth PKCE manager is unavailable on this host');
    const origin = ctx.origin?.replace(/\/+$/, '') || `http://${url.host}`;
    const redirectUri = `${origin}/oauth/callback`;
    const cat = connectors.findCatalogEntry(connId);

    if (method === 'GET') {
      let metaId = connId;
      let meta = getConnectorOwnerRow(connectors, metaId);
      if (!meta.exists && cat && cat.id !== connId) {
        const catMeta = getConnectorOwnerRow(connectors, cat.id);
        if (catMeta.exists) {
          metaId = cat.id;
          meta = catMeta;
        }
      }
      if (role !== 'admin' && isHostOnlyConnectorMeta(cat ?? { id: connId, kind: meta.kind, catalogId: meta.catalogId })) {
        throw forbidden('admin permission required for host-local connector');
      }
      if (meta.exists) {
        assertConnectorAccess(metaId, meta, userId, role, 'read');
      }
      sendJson(res, 200, {
        ok: true,
        connectorId: connId,
        redirectUri,
        oauthApp: ctx.oauth.getOAuthAppPublicMeta(connId),
        defaults: cat?.oauthProvider ?? null,
      });
      return true;
    }
    if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
      if (role !== 'admin') throw forbidden('admin permission required');
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const meta = ctx.oauth.saveOAuthAppConfig(connId, {
        clientId: String(body.clientId ?? ''),
        clientSecret:
          body.clientSecret === null
            ? null
            : typeof body.clientSecret === 'string'
              ? body.clientSecret
              : undefined,
        authorizeUrl: typeof body.authorizeUrl === 'string' ? body.authorizeUrl : undefined,
        tokenUrl: typeof body.tokenUrl === 'string' ? body.tokenUrl : undefined,
        scopes: Array.isArray(body.scopes)
          ? body.scopes.map(String)
          : typeof body.scopes === 'string'
            ? body.scopes.split(/[,\s]+/).filter(Boolean)
            : undefined,
        tokenEndpointAuthMethod:
          body.tokenEndpointAuthMethod === 'client_secret_post' ||
          body.tokenEndpointAuthMethod === 'client_secret_basic' ||
          body.tokenEndpointAuthMethod === 'none'
            ? (body.tokenEndpointAuthMethod as TokenEndpointAuthMethod)
            : undefined,
      });
      sendJson(res, 200, { ok: true, connectorId: connId, redirectUri, oauthApp: meta });
      return true;
    }
    if (method === 'DELETE') {
      if (role !== 'admin') throw forbidden('admin permission required');
      ctx.oauth.deleteOAuthAppConfig(connId);
      sendJson(res, 200, { ok: true, connectorId: connId });
      return true;
    }
  }

  /* ---------------------- /:id/authorize (Smart OAuth / DCR / Composio / Setup) ---------------------- */
  const authorizeMatch = /^\/([^/]+)\/authorize$/.exec(subPath);
  if (authorizeMatch && method === 'POST') {
    const rawConnId = decodeURIComponent(authorizeMatch[1]!);
    const connId = normalizeConnectorId(rawConnId);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    if (!connId) {
      throw notFound(`connector not found: ${rawConnId}`);
    }
    if (role !== 'admin' && isHostOnlyConnectorMeta({ id: connId })) {
      throw forbidden('admin permission required for host-local connector');
    }

    const cat = connectors.findCatalogEntry(connId);
    const canonicalConnId = cat?.id ?? connId;
    let connector =
      connectors.getConnector(connId) ??
      (canonicalConnId !== connId ? connectors.getConnector(canonicalConnId) : null);
    if (!connector && !cat) {
      throw notFound(`connector not found: ${connId}`);
    }
    if (!connector && cat && role !== 'admin' && isHostOnlyConnectorMeta(cat)) {
      throw forbidden('admin permission required for host-local connector');
    }
    if (connector) {
      const meta = getConnectorOwnerRow(connectors, connector.id);
      assertConnectorAccess(connector.id, meta, userId, role, 'read');
    }

    const ensureInstalled = (overrideUrl?: string) => {
      if (connector) return connector;
      const targetId = cat?.id ?? connId;
      const existing = getConnectorOwnerRow(connectors, targetId);
      if (existing.exists) {
        assertConnectorAccess(targetId, existing, userId, role, 'read');
      }
      const isSharedOAuth = cat?.kind === 'oauth' && !isHostOnlyConnectorMeta(cat);
      connector = connectors.installConnector({
        catalogId: targetId,
        id: targetId,
        ...(overrideUrl ? { url: overrideUrl } : {}),
        ownerUserId: role === 'admin' || isSharedOAuth ? null : (userId ?? null),
        sharedWithMembers: role === 'admin' || isSharedOAuth,
      });
      return connector;
    };

    // Explicit demo mode (kept for tests & sandbox exploration)
    if (body.mode === 'demo') {
      const inst = ensureInstalled();
      const account = connectors.addAccount(inst.id, {
        label: typeof body.label === 'string' ? body.label : undefined,
        demo: true,
        setDefault: true,
        ownerUserId: role === 'admin' ? null : (userId ?? null),
      });
      sendJson(res, 200, { ok: true, connectorId: inst.id, account });
      return true;
    }

    if (!ctx.oauth || !ctx.userId) {
      throw badRequest('OAuth PKCE manager is unavailable on this host');
    }

    const origin = ctx.origin?.replace(/\/+$/, '') || `http://${url.host}`;
    const redirectUri = String(body.redirectUri ?? `${origin}/oauth/callback`).trim();
    const strategy = String(body.strategy ?? 'auto').toLowerCase();
    const label = typeof body.label === 'string' ? body.label : undefined;
    const returnTo = typeof body.returnTo === 'string' ? body.returnTo : 'client';
    const rawAuthUrl = typeof body.authorizeUrl === 'string' ? body.authorizeUrl.trim() : '';
    const rawClientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    const rawClientSecret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
    const rawTokenUrl = typeof body.tokenUrl === 'string' ? body.tokenUrl.trim() : '';
    const explicitScopes = Array.isArray(body.scopes) ? body.scopes.map(String) : undefined;
    const defaultScopes = explicitScopes ?? (Array.isArray(connector?.scopes) && connector.scopes.length > 0 ? connector.scopes.map(String) : cat?.oauthProvider?.scopes ?? cat?.scopes);

    const parseRedirectUri = () => {
      return validateOAuthRedirectUri(redirectUri);
    };
    if (body.mode !== 'demo') {
      parseRedirectUri();
    }

    // 1. Explicit request-body authorizeUrl + clientId (backwards-compatible)
    if (rawAuthUrl && rawClientId) {
      validateOAuthEndpointUrl(rawAuthUrl, 'authorizeUrl');
      if (rawTokenUrl) {
        validateOAuthEndpointUrl(rawTokenUrl, 'tokenUrl');
      }
      parseRedirectUri();
      const inst = ensureInstalled();
      const started = ctx.oauth.startAuthorization({
        userId: ctx.userId,
        connectorId: inst.id,
        authorizeUrl: rawAuthUrl,
        ...(rawTokenUrl ? { tokenUrl: rawTokenUrl } : {}),
        clientId: rawClientId,
        ...(rawClientSecret ? { clientSecret: rawClientSecret } : {}),
        redirectUri,
        scopes: defaultScopes,
        label,
        returnTo,
      });
      sendJson(res, 200, {
        ok: true,
        strategy: 'oauth-app',
        connectorId: inst.id,
        state: started.state,
        codeChallenge: started.codeChallenge,
        codeChallengeMethod: started.codeChallengeMethod,
        authorizeUrl: started.authorizeUrl,
        authUrl: started.authorizeUrl,
        url: started.authorizeUrl,
      });
      return true;
    }

    const savedApp = ctx.oauth.getOAuthAppConfig(cat?.id ?? connId);
    const composioConfigured = Boolean(ctx.composio?.isEnabled());
    const toolkitSlug = cat?.composioToolkit;
    const mcpEndpointUrl =
      (connector?.url && (connector.kind === 'mcp-http' || connector.kind === 'mcp-sse' || cat?.mcpEndpointUrl)
        ? connector.url
        : cat?.mcpEndpointUrl) ?? '';

    const tryComposio = async () => {
      if (!ctx.composio || !composioConfigured || !toolkitSlug) return null;
      const cbUrl = parseRedirectUri();
      const inst = ensureInstalled();
      const stateHolder = ctx.oauth!.registerPendingComposioState({
        userId: ctx.userId!,
        connectorId: inst.id,
        toolkitSlug,
        redirectUri,
        label: label || `${inst.name} (Composio)`,
        returnTo,
      });
      cbUrl.searchParams.set('state', stateHolder.state);
      cbUrl.searchParams.set('provider', 'composio');
      const link = await ctx.composio.createConnectLink({
        toolkitSlug,
        displayName: inst.name,
        userId: ctx.userId!,
        callbackUrl: cbUrl.toString(),
      });
      const connectedAccountId = link.connectedAccountId?.trim();
      if (!connectedAccountId) {
        throw badRequest('Composio did not return a Connect Link connectedAccountId');
      }
      // Re-register with the real connectedAccountId returned by Composio
      ctx.oauth!.registerPendingComposioState({
        state: stateHolder.state,
        userId: ctx.userId!,
        connectorId: inst.id,
        toolkitSlug,
        connectedAccountId,
        redirectUri,
        label: label || `${inst.name} (Composio)`,
        returnTo,
      });
      return {
        ok: true,
        strategy: 'composio',
        connectorId: inst.id,
        state: stateHolder.state,
        authorizeUrl: link.redirectUrl,
        authUrl: link.redirectUrl,
        url: link.redirectUrl,
      };
    };

    const trySavedOAuthApp = () => {
      const appCfg = savedApp;
      if (!appCfg?.clientId) return null;
      const authUrl = rawAuthUrl || appCfg.authorizeUrl || cat?.oauthProvider?.authorizeUrl || '';
      const tokenUrl = rawTokenUrl || appCfg.tokenUrl || cat?.oauthProvider?.tokenUrl || '';
      if (!authUrl) return null;
      validateOAuthEndpointUrl(authUrl, 'authorizeUrl');
      if (tokenUrl) {
        validateOAuthEndpointUrl(tokenUrl, 'tokenUrl');
      }
      parseRedirectUri();
      const inst = ensureInstalled();
      const started = ctx.oauth!.startAuthorization({
        userId: ctx.userId!,
        connectorId: inst.id,
        authorizeUrl: authUrl,
        ...(tokenUrl ? { tokenUrl } : {}),
        clientId: appCfg.clientId,
        ...(appCfg.clientSecret ? { clientSecret: appCfg.clientSecret } : {}),
        tokenEndpointAuthMethod: appCfg.tokenEndpointAuthMethod ?? cat?.oauthProvider?.tokenEndpointAuthMethod,
        extraAuthParams: cat?.oauthProvider?.extraAuthParams,
        authProvider: 'oauth',
        scopes: explicitScopes ?? appCfg.scopes ?? defaultScopes,
        redirectUri,
        label,
        returnTo,
      });
      return {
        ok: true,
        strategy: 'oauth-app',
        connectorId: inst.id,
        state: started.state,
        codeChallenge: started.codeChallenge,
        codeChallengeMethod: started.codeChallengeMethod,
        authorizeUrl: started.authorizeUrl,
        authUrl: started.authorizeUrl,
        url: started.authorizeUrl,
      };
    };

    let discoveryDefaults: { authorizeUrl?: string; tokenUrl?: string; scopes?: string[]; reason?: string } | null = null;
    const tryMcpDcr = async () => {
      if (!mcpEndpointUrl || cat?.supportsDcr === false) return null;
      const disc = await ctx.oauth!.discoverAndRegisterMcpOAuth({
        connectorId: cat?.id ?? connId,
        endpointUrl: mcpEndpointUrl,
        redirectUri,
        clientName: 'RokBot',
      });
      if (!disc.ok || !disc.authorizeUrl || !disc.clientId) {
        discoveryDefaults = {
          authorizeUrl: disc.authorizeUrl,
          tokenUrl: disc.tokenUrl,
          scopes: disc.scopes,
          reason: disc.reason,
        };
        return null;
      }
      validateOAuthEndpointUrl(disc.authorizeUrl, 'authorizeUrl');
      if (disc.tokenUrl) {
        validateOAuthEndpointUrl(disc.tokenUrl, 'tokenUrl');
      }
      parseRedirectUri();
      const inst = ensureInstalled(mcpEndpointUrl);
      const started = ctx.oauth!.startAuthorization({
        userId: ctx.userId!,
        connectorId: inst.id,
        authorizeUrl: disc.authorizeUrl,
        ...(disc.tokenUrl ? { tokenUrl: disc.tokenUrl } : {}),
        clientId: disc.clientId,
        ...(disc.clientSecret ? { clientSecret: disc.clientSecret } : {}),
        tokenEndpointAuthMethod: disc.tokenEndpointAuthMethod,
        resource: disc.resource,
        authProvider: 'mcp-oauth',
        mcpEndpointUrl,
        scopes: explicitScopes ?? disc.scopes ?? defaultScopes,
        redirectUri,
        label: label || `${inst.name} (MCP OAuth)`,
        returnTo,
      });
      return {
        ok: true,
        strategy: 'mcp-dcr',
        connectorId: inst.id,
        state: started.state,
        codeChallenge: started.codeChallenge,
        codeChallengeMethod: started.codeChallengeMethod,
        authorizeUrl: started.authorizeUrl,
        authUrl: started.authorizeUrl,
        url: started.authorizeUrl,
      };
    };

    // Execute chosen strategy or auto waterfall
    if (strategy === 'composio') {
      const out = await tryComposio();
      if (out) {
        sendJson(res, 200, out);
        return true;
      }
    } else if (strategy === 'mcp-dcr') {
      const out = await tryMcpDcr();
      if (out) {
        sendJson(res, 200, out);
        return true;
      }
    } else if (strategy === 'oauth-app') {
      const out = trySavedOAuthApp();
      if (out) {
        sendJson(res, 200, out);
        return true;
      }
    } else {
      // Auto strategy:
      // 1. Saved OAuth App (explicit admin choice overrides auto DCR/gateway)
      const savedOut = trySavedOAuthApp();
      if (savedOut) {
        sendJson(res, 200, savedOut);
        return true;
      }
      // 2. Official Remote MCP OAuth 2.1 Discovery + DCR (zero external dependencies)
      if (mcpEndpointUrl && cat?.supportsDcr !== false) {
        const dcrOut = await tryMcpDcr();
        if (dcrOut) {
          sendJson(res, 200, dcrOut);
          return true;
        }
      }
      // 3. Managed Composio Gateway (unlocks Google/Outlook/Salesforce/etc.)
      if (composioConfigured && toolkitSlug) {
        try {
          const compOut = await tryComposio();
          if (compOut) {
            sendJson(res, 200, compOut);
            return true;
          }
        } catch (err) {
          discoveryDefaults = {
            ...(discoveryDefaults ?? {}),
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    // Do NOT silently install connector when setup is required!
    const authMethods: string[] = [];
    if (mcpEndpointUrl && cat?.supportsDcr !== false) authMethods.push('mcp-dcr');
    if (toolkitSlug) authMethods.push('composio');
    if (cat?.oauthProvider || discoveryDefaults?.authorizeUrl || savedApp) authMethods.push('oauth-app');
    if ((cat?.authFields?.length ?? 0) > 0 || cat?.authType === 'bearer' || cat?.authType === 'api-key') {
      authMethods.push('token');
    }
    if (authMethods.length === 0) authMethods.push('oauth-app', 'token');

    const defaults = {
      authorizeUrl: discoveryDefaults?.authorizeUrl || savedApp?.authorizeUrl || cat?.oauthProvider?.authorizeUrl || '',
      tokenUrl: discoveryDefaults?.tokenUrl || savedApp?.tokenUrl || cat?.oauthProvider?.tokenUrl || '',
      scopes: discoveryDefaults?.scopes || savedApp?.scopes || cat?.oauthProvider?.scopes || cat?.scopes || [],
      tokenEndpointAuthMethod: savedApp?.tokenEndpointAuthMethod || cat?.oauthProvider?.tokenEndpointAuthMethod || 'client_secret_post',
      docsUrl: cat?.oauthProvider?.docsUrl,
    };

    const targetId = connector?.id ?? cat?.id ?? connId;
    const targetName = connector?.name ?? cat?.name ?? connId;
    sendJson(res, 200, {
      ok: true,
      status: 'setup_required',
      needsSetup: true,
      connectorId: targetId,
      name: targetName,
      redirectUri,
      authMethods,
      defaults,
      authFields: cat?.authFields ?? [],
      tokenGuideUrl: cat?.tokenGuideUrl,
      composioToolkit: toolkitSlug,
      composioConfigured,
      mcpEndpointUrl: mcpEndpointUrl || undefined,
      oauthAppMeta: ctx.oauth.getOAuthAppPublicMeta(targetId),
      reason:
        discoveryDefaults?.reason ||
        (toolkitSlug && !composioConfigured
          ? 'Configure a Composio API Key for one-click managed OAuth, register your own OAuth Client ID, or paste a token/credentials directly.'
          : 'Configure an OAuth Client ID or paste an access token / API credentials to connect this app.'),
    });
    return true;
  }

  // /:id/accounts/:accountId
  const acctItemMatch = /^\/([^/]+)\/accounts\/([^/]+)$/.exec(subPath);
  if (acctItemMatch) {
    const connId = decodeURIComponent(acctItemMatch[1]!);
    const acctId = decodeURIComponent(acctItemMatch[2]!);
    const meta = getConnectorOwnerRow(connectors, connId);
    assertConnectorAccess(connId, meta, userId, role, 'read');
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
      assertConnectorAccess(connId, meta, userId, role, 'read');
      sendJson(res, 200, {
        ok: true,
        accounts: connectors.listAccountsForUser(connId, userId, role),
      });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const normalizedConnId = normalizeConnectorId(connId);
      if (!normalizedConnId) throw notFound(`connector not found: ${connId}`);
      if (role !== 'admin' && isHostOnlyConnectorMeta({ id: normalizedConnId })) {
        throw forbidden('admin permission required for host-local connector');
      }
      const cat = connectors.findCatalogEntry(normalizedConnId);
      let resolvedConnId = normalizedConnId;
      let meta = getConnectorOwnerRow(connectors, resolvedConnId);
      if (!meta.exists && cat && cat.id !== resolvedConnId) {
        const catMeta = getConnectorOwnerRow(connectors, cat.id);
        if (catMeta.exists) {
          resolvedConnId = cat.id;
          meta = catMeta;
        }
      }
      if (!meta.exists) {
        if (!cat) throw notFound(`connector not found: ${normalizedConnId}`);
        if (role !== 'admin' && isHostOnlyConnectorMeta(cat)) {
          throw forbidden('admin permission required for host-local connector');
        }
        resolvedConnId = cat.id;
      } else {
        assertConnectorAccess(resolvedConnId, meta, userId, role, 'read');
      }
      // Validate/sanitize account input before auto-installing a shared connector
      // so rejected requests leave no connector side effects behind.
      const accountInput = buildSanitizedAddAccountInput(body, role, userId);
      assertValidAddAccountCredentials(accountInput);
      if (!meta.exists) {
        const isSharedOAuth = cat!.kind === 'oauth' && !isHostOnlyConnectorMeta(cat!);
        connectors.installConnector({
          catalogId: cat!.id,
          id: cat!.id,
          ownerUserId: role === 'admin' || isSharedOAuth ? null : (userId ?? null),
          sharedWithMembers: role === 'admin' || isSharedOAuth,
        });
        meta = getConnectorOwnerRow(connectors, resolvedConnId);
      }
      assertConnectorAccess(resolvedConnId, meta, userId, role, 'read');
      const account = connectors.addAccount(resolvedConnId, accountInput);
      let health: unknown;
      if (body.verify === true) {
        try {
          health = await connectors.testConnector(resolvedConnId, { accountId: account.id, userId, role });
        } catch (err) {
          health = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      sendJson(res, 201, { ok: true, account, ...(health !== undefined ? { health } : {}) });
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
    await readJson(req, 16 * 1024).catch(() => ({}));
    const result = await connectors.testConnector(connId, { userId, role });
    sendJson(res, 200, result);
    return true;
  }

  // /:id/export
  const exportOneMatch = /^\/([^/]+)\/export$/.exec(subPath);
  if (exportOneMatch && method === 'GET') {
    const connId = decodeURIComponent(exportOneMatch[1]!);
    assertConnectorManageAccess(connectors, connId, userId, role);
    sendJson(res, 200, connectors.exportPackage(connId, { userId, role }));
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
      assertConnectorAccess(connId, meta, userId, role, 'read');
      const connector = connectors.getConnectorForUser(connId, userId, role);
      if (!connector) throw notFound(`connector not found: ${connId}`);
      sendJson(res, 200, { ok: true, connector });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      assertConnectorManageAccess(connectors, connId, userId, role);
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      if (role !== 'admin' && isHostOnlyConnectorMeta(body)) {
        throw forbidden('admin permission required for host-local connector kind');
      }
      const patch =
        role === 'admin'
          ? body
          : {
              ...sanitizeMemberConnectorPayload(body),
              sharedWithMembers: undefined,
              ownerUserId: undefined,
            };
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
