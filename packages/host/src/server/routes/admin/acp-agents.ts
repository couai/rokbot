import { badRequest, notFound, readJson, sendJson } from '../../../util/http.js';
import type { AdminRouteContext } from './context.js';

export async function handleAdminAcpAgentsRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, method, sub, auth, deps } = ctx;
  const registry = deps.acpRegistry ?? deps.kernel?.acpRegistry;

  if (sub === '/acp/agents' && method === 'GET') {
    if (!registry) throw notFound('ACP registry unavailable');
    sendJson(res, 200, {
      ok: true,
      agents: registry.listProfiles(),
      presets: registry.listPresets(),
    });
    return true;
  }

  const probeMatch = /^\/acp\/agents\/([^/]+)\/probe$/.exec(sub);
  if (probeMatch && method === 'POST') {
    if (!registry) throw notFound('ACP registry unavailable');
    const id = decodeURIComponent(probeMatch[1]!);
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await registry.probeAgent(id, {
      cwd: typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined,
      userId: auth.user.id,
      timeoutMs: typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined,
    });
    sendJson(res, 200, result);
    return true;
  }

  const itemMatch = /^\/acp\/agents\/([^/]+)$/.exec(sub);
  if (itemMatch) {
    if (!registry) throw notFound('ACP registry unavailable');
    const id = decodeURIComponent(itemMatch[1]!);
    if (method === 'PUT') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      try {
        const agent = registry.upsertProfile(id, body);
        sendJson(res, 200, { ok: true, agent });
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : String(err));
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = registry.deleteProfile(id);
      if (!deleted) throw notFound(`ACP agent profile not found: ${id}`);
      sendJson(res, 200, { ok: true, deleted: true });
      return true;
    }
  }

  return false;
}
