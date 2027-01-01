import fs from 'node:fs';
import type { ConnectorHealthResult, ConnectorToolDef } from '@rokbot/protocol';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import type { CatalogEntry } from '../catalog.js';
import type { ComposioGatewayManager } from '../composio.js';
import { executeLocalMcpTool, getLocalMcpTools, isLocalMcpId } from '../local-mcp.js';
import { executeNativeConnectorTool, testFeishuCredentials } from '../native-executors.js';
import type { ConnectorAccounts } from './accounts.js';
import { ignoreUnsupportedInitialize, isAuthRequired, type McpTransport } from './mcp-transport.js';
import { isHttpMcp, type ExtendedInstalledConnector } from './records.js';
import { normalizeConnectorTools } from '../tool-names.js';

interface HealthCheckDeps {
  db: HostDatabase;
  defaultWorkspaceDir: string;
  fetchImpl: FetchLike;
  lookupFn?: DnsLookupFn;
  accounts: ConnectorAccounts;
  mcp: McpTransport;
  composio?: ComposioGatewayManager;
  findCatalogEntry: (id: string) => CatalogEntry | undefined;
  updateTools: (id: string, tools: ConnectorToolDef[]) => void;
  emitConnectorsChanged: (payload: Record<string, unknown>) => void;
}

function canonicalSortedToolsKey(tools: readonly ConnectorToolDef[]): string {
  return JSON.stringify(
    [...tools]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((t) => ({
        name: t.name,
        exposedName: t.exposedName ?? null,
        description: t.description ?? '',
        readOnlyHint: t.readOnlyHint === true,
        enabled: t.enabled !== false,
        inputSchema: t.inputSchema ?? null,
      })),
  );
}

export async function checkConnectorHealth(
  deps: HealthCheckDeps,
  conn: ExtendedInstalledConnector,
  caller?: { accountId?: string; userId?: string; role?: 'admin' | 'member' },
): Promise<ConnectorHealthResult> {
  const id = conn.id;
  const start = Date.now();
  const presetId = conn.catalogId ?? conn.id;

  try {
    if (isLocalMcpId(presetId)) {
      const tools = normalizeConnectorTools(getLocalMcpTools(presetId), id);
      // Verify local MCP readiness
      if (presetId === 'mcp-filesystem') {
        const dir = typeof conn.config.rootDir === 'string' && conn.config.rootDir ? conn.config.rootDir : deps.defaultWorkspaceDir;
        fs.mkdirSync(dir, { recursive: true });
      } else if (presetId === 'mcp-sqlite' && typeof conn.config.dbPath === 'string' && conn.config.dbPath) {
        await executeLocalMcpTool({
          presetId,
          toolName: 'sqlite_list_tables',
          args: {},
          config: conn.config,
          defaultWorkspaceDir: deps.defaultWorkspaceDir,
          fetchImpl: deps.fetchImpl,
        });
      }
      const now = Date.now();
      if (canonicalSortedToolsKey(tools) !== canonicalSortedToolsKey(conn.tools)) {
        deps.db.db
          .prepare("UPDATE connectors SET tools_json = ?, status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(JSON.stringify(tools), now, now, id);
      } else {
        deps.db.db
          .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(now, now, id);
      }
      return {
        connectorId: id,
        ok: true,
        status: 'healthy',
        latencyMs: now - start,
        toolCount: tools.length,
        checkedAtMs: now,
        message: `Local MCP (${presetId}) ready with ${tools.length} tools`,
        error: null,
      };
    }

    const catEntry = deps.findCatalogEntry(presetId);
    const hasHttpActions = Boolean(
      (conn.config?.httpActions &&
        typeof conn.config.httpActions === 'object' &&
        Object.keys(conn.config.httpActions as Record<string, unknown>).length > 0) ||
        (catEntry?.httpActions && Object.keys(catEntry.httpActions).length > 0),
    );
    const effectiveMcpUrl = conn.url?.trim() || catEntry?.mcpEndpointUrl?.trim() || '';
    if (hasHttpActions && (conn.kind === 'http-api' || conn.kind === 'app' || !catEntry?.mcpEndpointUrl)) {
      const candidateAccounts = caller?.userId
        ? deps.accounts.listAccountsForUser(id, caller.userId, caller.role ?? 'member')
        : deps.accounts.listAccounts(id);
      const activeAcctForTest =
        (caller?.accountId ? candidateAccounts.find((a) => a.id === caller.accountId) : undefined) ??
        candidateAccounts.find((a) => a.isDefault) ??
        candidateAccounts[0];
      const testCreds = activeAcctForTest ? deps.accounts.getAccountCredentials(activeAcctForTest.id) : {};
      const baseUrl =
        (typeof testCreds.baseUrl === 'string' && testCreds.baseUrl.trim()) ||
        (typeof conn.config?.baseUrl === 'string' && conn.config.baseUrl.trim()) ||
        conn.url?.trim() ||
        '';
      const actionMap = {
        ...(catEntry?.httpActions ?? {}),
        ...((conn.config?.httpActions as Record<string, { urlTemplate?: string }> | undefined) ?? {}),
      };
      const needsBaseUrl = Object.values(actionMap).some((a) =>
        /\{\{\s*config\.baseUrl\s*\}\}/i.test(String(a?.urlTemplate ?? '')),
      );
      const now = Date.now();
      if (needsBaseUrl && !/^https?:\/\//i.test(baseUrl)) {
        deps.db.db
          .prepare("UPDATE connectors SET status = 'auth-required', last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
          .run(now, 'Base URL is required', now, id);
        return {
          connectorId: id,
          ok: false,
          status: 'auth-required',
          latencyMs: now - start,
          toolCount: conn.tools.length,
          checkedAtMs: now,
          message: 'Base URL (https://...) is required for declarative HTTP actions',
          error: 'Base URL is required',
        };
      }
      deps.db.db
        .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
        .run(now, now, id);
      return {
        connectorId: id,
        ok: true,
        status: 'healthy',
        latencyMs: now - start,
        toolCount: conn.tools.length,
        checkedAtMs: now,
        message: `Declarative HTTP connector ready with ${conn.tools.length} tool(s)`,
        error: null,
      };
    }
    if (!effectiveMcpUrl && (conn.kind === 'mcp-http' || conn.kind === 'mcp-sse' || conn.kind === 'mcp')) {
      throw new Error('MCP endpoint URL is required');
    }
    const candidateAccounts = caller?.userId
      ? deps.accounts.listAccountsForUser(id, caller.userId, caller.role ?? 'member')
      : deps.accounts.listAccounts(id);
    const activeAcctForTest =
      (caller?.accountId ? candidateAccounts.find((a) => a.id === caller.accountId) : undefined) ??
      candidateAccounts.find((a) => a.isDefault) ??
      candidateAccounts[0];
    const testCreds = activeAcctForTest ? deps.accounts.getAccountCredentials(activeAcctForTest.id) : {};
    const testToken =
      (typeof testCreds.accessToken === 'string' && testCreds.accessToken) ||
      (typeof testCreds.apiKey === 'string' && testCreds.apiKey) ||
      '';
    const isTestDemo = Boolean(testCreds.demo) || testToken.startsWith('demo-oauth-');

    if (
      effectiveMcpUrl &&
      (isHttpMcp(conn.kind) ||
        (conn.kind === 'oauth' &&
          testCreds.authProvider !== 'composio' &&
          Boolean(testToken) &&
          !isTestDemo &&
          (Boolean(catEntry?.mcpEndpointUrl) || testCreds.authProvider === 'mcp-oauth')))
    ) {
      // Remote HTTP/SSE/Streamable-HTTP MCP discovery
      // Direct servers must use the same saved credentials for tests and calls.
      const callerRole: 'admin' | 'member' = caller?.userId ? (caller.role === 'admin' ? 'admin' : 'member') : 'admin';
      const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && !conn.ownerUserId);
      const testAuth = isHttpMcp(conn.kind)
        ? caller?.userId
          ? {
              accountId: activeAcctForTest?.id,
              userId: caller.userId,
              overrideToken: testToken || undefined,
              suppressConnectorAuth,
              disableUnscopedAccountFallback: true,
            }
          : undefined
        : {
            accountId: activeAcctForTest?.id,
            userId: caller?.userId,
            overrideToken: testToken || undefined,
            disableUnscopedAccountFallback: Boolean(caller?.userId || caller?.accountId),
            suppressConnectorAuth,
          };
      try {
        await deps.mcp.jsonRpc(
          id,
          effectiveMcpUrl,
          'initialize',
          {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'rokbot-host', version: '0.1.0' },
          },
          testAuth,
        );
      } catch (err) {
        ignoreUnsupportedInitialize(err);
      }
      const listResult = (await deps.mcp.jsonRpc(
        id,
        effectiveMcpUrl,
        'tools/list',
        {},
        testAuth,
      )) as {
        tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
      };
      const rawTools = Array.isArray(listResult?.tools) ? listResult.tools : [];
      const discovered: ConnectorToolDef[] = normalizeConnectorTools(
        rawTools
          .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
          .map((t) => ({
            name: String(t.name),
            connectorId: id,
            description: String(t.description ?? ''),
            inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
            enabled: !conn.disabledTools.includes(String(t.name)),
          })),
        id,
      );
      const now = Date.now();
      const toolsChanged = canonicalSortedToolsKey(discovered) !== canonicalSortedToolsKey(conn.tools);
      if (toolsChanged) {
        deps.db.db
          .prepare("UPDATE connectors SET tools_json = ?, status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(JSON.stringify(discovered), now, now, id);
      } else {
        deps.db.db
          .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(now, now, id);
      }
      if (conn.status === 'auth-required') deps.emitConnectorsChanged({ type: 'updated', connectorId: id });
      return {
        connectorId: id,
        ok: true,
        status: 'healthy',
        latencyMs: now - start,
        toolCount: discovered.length,
        oauthValid: true,
        checkedAtMs: now,
        message: `Discovered ${discovered.length} remote MCP tool(s)`,
        error: null,
      };
    }

    if (conn.kind === 'oauth' && testCreds.authProvider === 'composio' && deps.composio) {
      const extId = typeof testCreds.externalAccountId === 'string' ? testCreds.externalAccountId : '';
      if (extId) {
        await deps.composio.getConnectedAccount(extId);
      }
      let toolCount = conn.tools.length;
      const toolkitSlug = typeof testCreds.toolkitSlug === 'string' ? testCreds.toolkitSlug : catEntry?.composioToolkit;
      if (toolkitSlug) {
        const synced = await deps.composio.listToolkitTools(toolkitSlug, 30);
        if (synced.length > 0) {
          if (canonicalSortedToolsKey(synced) !== canonicalSortedToolsKey(conn.tools)) {
            deps.updateTools(id, synced);
          }
          toolCount = synced.length;
        }
      }
      const now = Date.now();
      deps.db.db
        .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
        .run(now, now, id);
      return {
        connectorId: id,
        ok: true,
        status: 'healthy',
        latencyMs: now - start,
        toolCount,
        oauthValid: true,
        checkedAtMs: now,
        message: `Composio connected (${toolCount} tools)`,
        error: null,
      };
    }

    if (presetId === 'feishu' && !isTestDemo && activeAcctForTest) {
      const check = await testFeishuCredentials(testCreds, deps.fetchImpl, deps.lookupFn);
      const now = Date.now();
      deps.db.db
        .prepare("UPDATE connectors SET status = ?, last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
        .run(check.ok ? 'connected' : 'error', now, check.ok ? null : check.error ?? check.message, now, id);
      return {
        connectorId: id,
        ok: check.ok,
        status: check.ok ? 'healthy' : 'error',
        latencyMs: now - start,
        toolCount: conn.tools.length,
        oauthValid: check.ok,
        checkedAtMs: now,
        message: check.message,
        error: check.ok ? null : (check.error ?? check.message),
      };
    }

    if (presetId === 'telegram' && !isTestDemo && testToken) {
      const tgRes = await executeNativeConnectorTool({
        presetId: 'telegram',
        toolName: 'telegram_get_me',
        args: {},
        creds: testCreds,
        token: testToken,
        fetchImpl: deps.fetchImpl,
        lookupFn: deps.lookupFn,
      });
      const now = Date.now();
      const ok = Boolean(tgRes && !tgRes.isError);
      const botName = ok
        ? String(((tgRes?.output as Record<string, unknown> | null)?.result as Record<string, unknown> | null)?.username ?? 'bot')
        : '';
      deps.db.db
        .prepare("UPDATE connectors SET status = ?, last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
        .run(ok ? 'connected' : 'error', now, ok ? null : JSON.stringify(tgRes?.output ?? 'Telegram error').slice(0, 200), now, id);
      return {
        connectorId: id,
        ok,
        status: ok ? 'healthy' : 'error',
        latencyMs: now - start,
        toolCount: conn.tools.length,
        oauthValid: ok,
        checkedAtMs: now,
        message: ok ? `Telegram bot @${botName} verified` : 'Telegram token check failed',
        error: ok ? null : 'Telegram token check failed',
      };
    }

    if (conn.kind === 'oauth' || conn.kind === 'app') {
      const accounts = candidateAccounts;
      const active = accounts.find((a) => a.status === 'active');
      const hasCred = Boolean(
        active ||
          ((!caller?.userId || caller.role === 'admin' || conn.ownerUserId === caller.userId) &&
            deps.accounts.hasDirectConnectorAuth(id)),
      );
      const now = Date.now();
      if (!hasCred) {
        deps.db.db
          .prepare("UPDATE connectors SET status = 'auth-required', last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
          .run(now, 'No active OAuth account or API credential', now, id);
        return {
          connectorId: id,
          ok: false,
          status: 'auth-required',
          latencyMs: now - start,
          toolCount: conn.tools.length,
          oauthValid: false,
          checkedAtMs: now,
          message: 'Authentication required',
          error: 'No active OAuth account or API credential',
        };
      }
      deps.db.db
        .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
        .run(now, now, id);
      return {
        connectorId: id,
        ok: true,
        status: 'healthy',
        latencyMs: now - start,
        toolCount: conn.tools.length,
        oauthValid: true,
        checkedAtMs: now,
        message: `Connected (${active?.label ?? 'credential configured'})`,
        error: null,
      };
    }

    const now = Date.now();
    deps.db.db
      .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
      .run(now, now, id);
    return {
      connectorId: id,
      ok: true,
      status: 'healthy',
      latencyMs: now - start,
      toolCount: conn.tools.length,
      checkedAtMs: now,
      message: 'Connector ready',
      error: null,
    };
  } catch (err) {
    const now = Date.now();
    const errMsg = err instanceof Error ? err.message : String(err);
    const authRequired = isAuthRequired(err) || (isHttpMcp(conn.kind) && conn.status === 'auth-required');
    deps.db.db
      .prepare('UPDATE connectors SET status = ?, last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?')
      .run(authRequired ? 'auth-required' : 'error', now, errMsg, now, id);
    return {
      connectorId: id,
      ok: false,
      status: authRequired ? 'auth-required' : 'unreachable',
      latencyMs: now - start,
      toolCount: conn.tools.length,
      checkedAtMs: now,
      message: errMsg,
      error: errMsg,
    };
  }
}
