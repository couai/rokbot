import type { IncomingMessage, ServerResponse } from 'node:http';
import { hasHuaweiAccount, setHuaweiAccount } from '../notifications/harmony-push.js';
import { assertSafeMutationOrigin, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import { listHarmonyReleases, publishHarmonyUpdate } from './harmony-updates.js';
import type { AdminDeps } from './route-deps.js';
import { isLoopbackAdminRequest, type AdminRouteContext } from './routes/admin/context.js';
import { handleAdminPublicRoutes } from './routes/admin/public.js';
import { handleAdminUsersDevicesRoutes } from './routes/admin/users-devices.js';
import { handleAdminOpsProactiveSkillsRoutes } from './routes/admin/ops-proactive-skills.js';
import { handleAdminModelsCoreRoutes } from './routes/admin/models-core.js';
import { handleAdminModelsOAuthPluginsRoutes } from './routes/admin/models-oauth-plugins.js';
import { handleAdminExtensionsPromptsRoutes } from './routes/admin/extensions-prompts.js';
import { handleAdminMediaRoutes } from './routes/admin/media-routes.js';
import { handleAdminBackupRoutes } from './routes/admin/backup-system.js';
import { handleAdminComputersBoxesRoutes } from './routes/admin/computers-boxes.js';
import { handleAdminWebhooksNetworkUpdatesRoutes } from './routes/admin/webhooks-network-updates.js';
import { handleAdminMigrateMemoryRoutes } from './routes/admin/migrate-memory.js';
import { handleAdminAcpAgentsRoutes } from './routes/admin/acp-agents.js';
import { handleAdminDiagnosticsGrantsRoutes } from './routes/admin/diagnostics-grants.js';

export type { AdminDeps } from './route-deps.js';
export { isLoopbackAdminRequest };

const AUTH_ADMIN_SUB_ROUTERS: Array<(ctx: AdminRouteContext) => Promise<boolean>> = [
  handleAdminUsersDevicesRoutes,
  handleAdminOpsProactiveSkillsRoutes,
  handleAdminModelsCoreRoutes,
  handleAdminModelsOAuthPluginsRoutes,
  handleAdminExtensionsPromptsRoutes,
  handleAdminMediaRoutes,
  handleAdminBackupRoutes,
  handleAdminComputersBoxesRoutes,
  handleAdminWebhooksNetworkUpdatesRoutes,
  handleAdminMigrateMemoryRoutes,
  handleAdminAcpAgentsRoutes,
  handleAdminDiagnosticsGrantsRoutes,
];

export async function handleAdminApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AdminDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const sub = url.pathname.slice('/admin/api'.length);

  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    assertSafeMutationOrigin(req);
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      throw forbidden('cross-site admin mutation forbidden');
    }
  }

  /* -------------------------- Public Admin Routes -------------------------- */
  const isLocalRequest = isLoopbackAdminRequest(req);
  if (await handleAdminPublicRoutes(req, res, url, method, sub, deps, isLocalRequest)) {
    return true;
  }

  /* ---------------------- Authenticated Admin Routes ---------------------- */
  const auth = deps.auth.authenticateAdminSession(req, true);

  if (sub === '/harmony/push' && (method === 'GET' || method === 'PUT')) {
    if (method === 'PUT') {
      const body = await readJson(req, 64 * 1024) as { serviceAccount?: unknown };
      setHuaweiAccount(deps.db, body.serviceAccount);
    }
    sendJson(res, 200, { ok: true, configured: hasHuaweiAccount(deps.db) });
    return true;
  }
  if (sub === '/harmony/releases' && (method === 'GET' || method === 'POST')) {
    const result = method === 'POST'
      ? { release: await publishHarmonyUpdate(req, url, deps.db) }
      : { releases: listHarmonyReleases(deps.db) };
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const ctx: AdminRouteContext = { req, res, url, method, sub, auth, deps, isLocalRequest };

  for (const handler of AUTH_ADMIN_SUB_ROUTERS) {
    if (await handler(ctx)) {
      return true;
    }
  }

  throw notFound(`unknown admin route: ${sub}`);
}
