import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import type { ComposioGatewayManager } from '../connectors/composio.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { OAuthPkceManager } from '../connectors/oauth.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { ModelOAuthManager } from '../kernel/oauth-providers.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { ModelRouter } from '../kernel/router.js';
import type { AutomationScheduler } from '../kernel/scheduler.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AgyRuntimeContext } from '../plugins/agy-remote.js';
import type { CodingWorkbenchRuntimeContext } from '../plugins/coding-workbench-remote.js';
import type { HostDatabase } from '../storage/db.js';
import { sendJson } from '../util/http.js';
import type { HotReloadResult, HotReloadScope } from './app.js';
import type { AttachmentService } from './attachments.js';
import type { LinkPreviewService } from './link-preview.js';
import type { LocalExecBridge } from './local-exec.js';
import { handleR24ParityRoute } from './r24-routes.js';
import { HOST_VERSION, type RpcRouter } from './rpc.js';
import type { HostUpdatesService } from './updates.js';
import type { VoiceGateway } from './voice.js';
import { detectCanvasRequiredConnectors, type LocalRouteContext } from './routes/local/helpers.js';
import { handleLocalModelContextRoutes } from './routes/local/model-context.js';
import { handleLocalSuggestionsMessagesRoutes } from './routes/local/suggestions-messages.js';
import { handleLocalLibraryCanvasesRoutes } from './routes/local/library-canvases.js';
import { handleLocalProfileUsageComputersRoutes } from './routes/local/profile-usage-computers.js';
import { handleLocalDevicesAudioVoiceRoutes } from './routes/local/devices-audio-voice.js';
import { handleLocalTasksProactiveUpdatesRoutes } from './routes/local/tasks-proactive-updates.js';
import { handleLocalMemoryInboxRoutes } from './routes/local/memory-inbox.js';
import { handleLocalAgentsRoutes } from './routes/local/agents.js';
import { handleLocalSkillsAutomationsConnectorsRoutes } from './routes/local/skills-automations-connectors.js';

export { detectCanvasRequiredConnectors };

export interface LocalDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  router: ModelRouter;
  kernel: AgentKernel;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  connectors: ConnectorsManager;
  cuaRelay: CuaRelay;
  scheduler: AutomationScheduler;
  attachments: AttachmentService;
  voice: VoiceGateway;
  localExec?: LocalExecBridge;
  agyRuntime?: AgyRuntimeContext;
  workbenchRuntime?: CodingWorkbenchRuntimeContext;
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  modelOAuth?: ModelOAuthManager;
  linkPreview: LinkPreviewService;
  updates?: HostUpdatesService;
  rpc: RpcRouter;
  push?: PushDispatcher;
  fetchImpl?: FetchLike;
}


const LOCAL_SUB_ROUTERS: Array<(ctx: LocalRouteContext) => Promise<boolean>> = [
  handleLocalModelContextRoutes,
  handleLocalSuggestionsMessagesRoutes,
  handleLocalLibraryCanvasesRoutes,
  handleLocalProfileUsageComputersRoutes,
  handleLocalDevicesAudioVoiceRoutes,
  handleLocalTasksProactiveUpdatesRoutes,
  handleLocalMemoryInboxRoutes,
  handleLocalAgentsRoutes,
  handleLocalSkillsAutomationsConnectorsRoutes,
];

export async function handleLocalRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  deps: LocalDeps,
  origin: string,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  /* ---------------------------- 1. Status ---------------------------- */
  if (pathname === '/local/status' && method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      initialized: deps.auth.isInitialized(),
      needsModel: deps.router.needsModel(),
      canConfigureModel: auth.hasAdminStepUp,
      hostVersion: HOST_VERSION,
      defaultMachineId: 'local',
      role: auth.user.role,
      user: {
        id: auth.user.id,
        username: auth.user.username,
        displayName: auth.user.displayName,
        role: auth.user.role,
      },
    });
    return true;
  }

  if (await handleR24ParityRoute(req, res, url, pathname, method, origin, auth, deps)) {
    return true;
  }

  const ctx: LocalRouteContext = { req, res, url, pathname, method, auth, deps, origin };
  for (const handler of LOCAL_SUB_ROUTERS) {
    if (await handler(ctx)) {
      return true;
    }
  }

  return false;
}
