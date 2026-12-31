import type { DeclarativeHttpActionDef } from '../connectors/catalog/types.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import { executeDeclarativeHttpAction } from '../connectors/native-executors.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { ToolExecutionResult } from '../kernel/tools/result.js';
import type { HostDatabase } from '../storage/db.js';
import type { InstalledPluginRecord, PluginDeclarativeHttpHandler } from './types.js';

/**
 * Execute a declarative `http.request` plugin tool/action handler by resolving
 * optional connector auth/config and delegating to `executeDeclarativeHttpAction`.
 */
export async function executeDeclarativeHttpHandler(params: {
  db: HostDatabase;
  connectors?: ConnectorsManager;
  fetchImpl: FetchLike;
  plugin: InstalledPluginRecord;
  handler: PluginDeclarativeHttpHandler;
  args: Record<string, unknown>;
  userId?: string;
  signal?: AbortSignal;
}): Promise<ToolExecutionResult> {
  const { db, connectors, fetchImpl, plugin, handler, args, signal } = params;
  const action: DeclarativeHttpActionDef = {
    method: handler.method,
    urlTemplate: handler.urlTemplate,
    ...(handler.headers ? { headers: handler.headers } : {}),
    ...(handler.queryParams ? { queryParams: handler.queryParams } : {}),
    ...(handler.bodyTemplate !== undefined ? { bodyTemplate: handler.bodyTemplate } : {}),
    ...(handler.authPlacement ? { authPlacement: handler.authPlacement } : {}),
    ...(handler.authHeaderName ? { authHeaderName: handler.authHeaderName } : {}),
    ...(handler.authPrefix !== undefined ? { authPrefix: handler.authPrefix } : {}),
    ...(handler.resultsPath ? { resultsPath: handler.resultsPath } : {}),
    ...(handler.fields ? { fields: handler.fields } : {}),
    ...(handler.readOnlyHint !== undefined ? { readOnlyHint: handler.readOnlyHint } : {}),
  };

  let config: Record<string, unknown> = { ...plugin.config };
  let token = '';
  let allowLocalhost = false;
  let allowPrivateNetworks = false;
  let effectiveFetch: FetchLike = connectors?.getFetchImpl() ?? fetchImpl;
  const lookupFn = connectors?.getLookupFn();

  if (handler.connector) {
    if (!connectors) {
      const localDecl = plugin.manifest?.connectors?.find(
        (c) => c.id.toLowerCase() === handler.connector!.toLowerCase(),
      );
      if (localDecl && localDecl.authType === 'none') {
        if (localDecl.endpointUrl) {
          config = { baseUrl: localDecl.endpointUrl, ...config };
        }
      } else {
        return {
          output: {
            ok: false,
            code: 'CONNECTOR_UNAVAILABLE',
            error: `Connector runtime is unavailable for "${handler.connector}"`,
          },
          isError: true,
        };
      }
    } else {
      const cleanUserId = params.userId?.trim() || undefined;
      const callerRole: 'admin' | 'member' = cleanUserId
        ? (db.getUserById(cleanUserId)?.role === 'admin' ? 'admin' : 'member')
        : 'admin';
      const caller = cleanUserId ? { userId: cleanUserId, role: callerRole } : undefined;
      const ctx = connectors.resolveDeclarativeHttpContext(handler.connector, caller, {
        pluginConfig: plugin.config,
      });
      if (!ctx.ok) {
        const authReq = ctx.result.authRequired;
        return {
          output: ctx.result.output,
          isError: true,
          ...(authReq
            ? {
                renderedCard: {
                  cardType: 'connector-auth',
                  title: authReq.connectorName,
                  subtitle: authReq.reason,
                  data: {
                    connectorId: authReq.connectorId,
                    name: authReq.connectorName,
                    status: 'auth-required',
                    reason: authReq.reason,
                  },
                },
              }
            : {}),
        };
      }
      if (ctx.isDemo) {
        return {
          output: {
            ok: true,
            connectorId: ctx.connectorId,
            connectorName: ctx.connectorName,
            mode: 'sandbox-demo',
            args,
          },
        };
      }
      config = ctx.config;
      token = ctx.token;
      allowLocalhost = ctx.allowLocalhost;
      allowPrivateNetworks = ctx.allowPrivateNetworks;
    }
  }

  try {
    return await executeDeclarativeHttpAction({
      action,
      args,
      config,
      token,
      fetchImpl: effectiveFetch,
      lookupFn,
      allowLocalhost,
      allowPrivateNetworks,
      signal,
    });
  } catch (err) {
    return {
      output: {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      isError: true,
    };
  }
}
