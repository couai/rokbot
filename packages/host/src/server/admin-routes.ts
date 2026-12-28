import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import type { BoxUpdaterService } from '../box/updater.js';
import type { ComposioGatewayManager } from '../connectors/composio.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { OAuthPkceManager } from '../connectors/oauth.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { MagpiePluginHost } from '../kernel/magpie-plugin-host.js';
import type { ModelOAuthManager } from '../kernel/oauth-providers.js';
import type { OAuthQuotaService } from '../kernel/oauth-quota.js';
import type { ProviderPluginManager } from '../kernel/provider-plugins.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { ModelRouter } from '../kernel/router.js';
import type { AutomationScheduler } from '../kernel/scheduler.js';
import type { HostDatabase } from '../storage/db.js';
import { assertSafeMutationOrigin, forbidden, notFound } from '../util/http.js';
import type { HotReloadResult, HotReloadScope } from './app.js';
import type { AttachmentService } from './attachments.js';
import type { TailcatNetworkService } from './tailcat.js';
import type { HostUpdatesService } from './updates.js';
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

export { isLoopbackAdminRequest };

export interface AdminDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  router: ModelRouter;
  kernel?: AgentKernel;
  modelOAuth?: ModelOAuthManager;
  oauthQuota?: OAuthQuotaService;
  providerPlugins?: ProviderPluginManager;
  magpiePlugins?: MagpiePluginHost;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  scheduler: AutomationScheduler;
  connectors: ConnectorsManager;
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  cuaRelay: CuaRelay;
  updates?: HostUpdatesService;
  boxUpdater?: BoxUpdaterService;
  tailcat?: TailcatNetworkService;
  bootId?: string;
  attachments?: AttachmentService;
  origin?: string;
  webDistDir?: string;
  fetchImpl?: FetchLike;
}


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
  const ctx: AdminRouteContext = { req, res, url, method, sub, auth, deps, isLocalRequest };

  for (const handler of AUTH_ADMIN_SUB_ROUTERS) {
    if (await handler(ctx)) {
      return true;
    }
  }

  throw notFound(`unknown admin route: ${sub}`);
}
