import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth/service.js';
import { sendJson } from '../util/http.js';
import type { LocalDeps } from './route-deps.js';
import { handleR24ParityRoute } from './r24-routes.js';
import { handleHarmonyLocal } from './harmony-local.js';
import { handleHarmonyUpdate } from './harmony-updates.js';
import { HOST_VERSION } from './rpc.js';
import { detectCanvasRequiredConnectors, type LocalRouteContext } from './routes/local/helpers.js';
import { handleLocalModelContextRoutes } from './routes/local/model-context.js';
import { handleLocalSuggestionsMessagesRoutes } from './routes/local/suggestions-messages.js';
import { handleLocalLibraryCanvasesRoutes } from './routes/local/library-canvases.js';
import { handleLocalProfileUsageComputersRoutes } from './routes/local/profile-usage-computers.js';
import { handleLocalDevicesAudioVoiceRoutes } from './routes/local/devices-audio-voice.js';
import { handleLocalTasksProactiveUpdatesRoutes } from './routes/local/tasks-proactive-updates.js';
import { handleLocalMemoryInboxRoutes } from './routes/local/memory-inbox.js';
import { handleLocalAgentsRoutes } from './routes/local/agents.js';
import { handleLocalAcpRoutes } from './routes/local/acp.js';
import { handleLocalSkillsAutomationsConnectorsRoutes } from './routes/local/skills-automations-connectors.js';

export type { LocalDeps } from './route-deps.js';
export { detectCanvasRequiredConnectors };

const LOCAL_SUB_ROUTERS: Array<(ctx: LocalRouteContext) => Promise<boolean>> = [
  handleLocalModelContextRoutes,
  handleLocalSuggestionsMessagesRoutes,
  handleLocalLibraryCanvasesRoutes,
  handleLocalProfileUsageComputersRoutes,
  handleLocalDevicesAudioVoiceRoutes,
  handleLocalTasksProactiveUpdatesRoutes,
  handleLocalMemoryInboxRoutes,
  handleLocalAgentsRoutes,
  handleLocalAcpRoutes,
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

  if (handleHarmonyUpdate(req, res, url, origin, deps.db) ||
      await handleR24ParityRoute(req, res, url, pathname, method, origin, auth, deps) ||
      await handleHarmonyLocal(req, res, url, auth, deps)) {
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
