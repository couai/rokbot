import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth/service.js';
import { badRequest, conflict, forbidden, HttpError, notFound, readJson, sendJson } from '../util/http.js';
import type { LocalDeps } from './route-deps.js';

function requireAdmin(auth: AuthContext) {
  if (auth.user.role !== 'admin') throw forbidden('administrator access required');
}

export async function handleHarmonyLocal(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  deps: LocalDeps,
): Promise<boolean> {
  const { pathname } = url;
  const method = req.method ?? 'GET';
  const { db, boxManager, connectors } = deps;

  if (pathname === '/local/boxes' && method === 'GET') {
    const boxes = boxManager.listRegisteredBoxes().filter((box) => box.enabled).map((box) => ({
      id: box.id, name: box.name, kind: box.kind, isDefault: box.isDefault,
    }));
    const bindings = Object.fromEntries(db.listAgentRecordsForUser(auth.user.id, auth.user.role)
      .map(({ id }) => [id, boxManager.getBotBinding(id)]));
    sendJson(res, 200, { ok: true, available: true, boxes, bindings, defaultBoxId: boxManager.getDefaultRegisteredBox()?.id ?? null });
    return true;
  }
  const botMatch = /^\/local\/bots\/([^/]+)\/box$/.exec(pathname);
  if (botMatch) {
    const id = decodeURIComponent(botMatch[1]!);
    const agent = deps.auth.assertAgentAccess(auth, id);
    if (method === 'PUT' || method === 'DELETE') {
      requireAdmin(auth);
      const body = method === 'PUT' ? await readJson(req, 16 * 1024) as Record<string, unknown> : {};
      const boxId = body.executionBoxId ?? null;
      if (boxId === 'host' && db.getUserById(agent.ownerUserId)?.role !== 'admin') {
        throw forbidden('host execution mode is restricted to admin-owned bots');
      }
      boxManager.setBotBinding(id, boxId);
      deps.bus.publish('forever-box', { agentId: id, executionBoxId: boxManager.getBotBinding(id), updatedAtMs: Date.now() },
        { ownerUserId: agent.ownerUserId, agentId: id });
    } else if (method !== 'GET') {
      throw new HttpError(405, 'method not allowed');
    }
    const binding = boxManager.getBotBinding(id) ?? 'default';
    sendJson(res, 200, { ok: true, binding, mode: boxManager.resolveExecutionCapabilitiesForAgent(id).resolved.mode });
    return true;
  }

  if (pathname === '/local/auto-approve-rules' || pathname === '/local/auto-approve-audit') {
    requireAdmin(auth);
    if (pathname.endsWith('-audit') && method === 'GET') {
      const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10) || 100;
      const records = connectors.listAutoApproveAudit(undefined, limit).map((row) => ({
        ...row, atMs: row.decidedAtMs, tool: row.toolName, target: row.command ?? '', applied: row.decision === 'allow',
      }));
      sendJson(res, 200, { ok: true, records });
      return true;
    }
    if (pathname.endsWith('-rules') && (method === 'GET' || method === 'DELETE')) {
      const rules = connectors.listAutoApproveRules().map((row) => ({
        id: row.id, rule: row.name, createdAtMs: row.createdAtMs,
      }));
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, rules });
      } else {
        const body = await readJson(req, 16 * 1024) as Record<string, unknown>;
        if (typeof (body.id ?? body.rule) !== 'string') throw badRequest('expected a rule ID or name');
        const matches = rules.filter((rule) => body.id ? rule.id === body.id : rule.rule === body.rule);
        if (matches.length > 1) throw conflict('multiple rules match; specify an ID');
        if (!matches[0] || !connectors.deleteAutoApproveRule(matches[0].id)) throw notFound('rule not found');
        sendJson(res, 200, { ok: true });
      }
      return true;
    }
    throw new HttpError(405, 'method not allowed');
  }
  return false;
}
