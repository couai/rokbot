import { sendJson } from '../../../util/http.js';
import type { LocalRouteContext } from './helpers.js';

export async function handleLocalAcpRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { res, url, pathname, method, auth, deps } = ctx;

  if (pathname === '/local/acp/agents' && method === 'GET') {
    const agentId = url.searchParams.get('agentId')?.trim() || undefined;
    const listed = deps.kernel?.acpRunner
      ? deps.kernel.acpRunner.listAgents({ userId: auth.user.id, agentId })
      : { agents: [] };
    sendJson(res, 200, {
      ok: true,
      agents: listed.agents,
      canConfigure: auth.user.role === 'admin',
    });
    return true;
  }

  return false;
}
