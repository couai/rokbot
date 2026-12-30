import { verifyWebhookBearer, verifyWebhookHmac } from '../../kernel/scheduler.js';
import { getPluginEngine } from '../../plugins/engine.js';
import { badRequest, HttpError, notFound, readBody, sendJson } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { RequestContext } from './context.js';

export async function handleInboundWebhook(ctx: RequestContext, webhookId: string): Promise<void> {
  const { req, res, services } = ctx;
  const row = services.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
    | Record<string, unknown>
    | undefined;
  if (!row || !row.enabled) throw notFound('webhook not found');
  if (row.direction === 'outbound') {
    throw badRequest('webhook is configured as outbound-only');
  }
  const rawBody = await readBody(req, 256 * 1024);
  const authHeader = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  const sigHeader = req.headers['x-rokbot-signature-256'] ?? req.headers['x-rokbot-signature'];
  const sigStr = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
  const bearerValid = verifyWebhookBearer(String(row.secret), authHeader);
  const hmacValid = verifyWebhookHmac(String(row.secret), rawBody, sigStr);
  if (!bearerValid && !hmacValid) {
    services.db.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, received_at_ms)
         VALUES (?, ?, ?, 401, 0, ?, 0, 'invalid HMAC-SHA256 webhook signature', ?)`,
      )
      .run(uuid(), webhookId, row.automation_id ? String(row.automation_id) : null, req.socket.remoteAddress ?? null, Date.now());
    throw new HttpError(401, 'invalid HMAC-SHA256 webhook signature');
  }

  const boundedRaw = rawBody.subarray(0, 16 * 1024).toString('utf8');
  let parsed: Record<string, unknown> = {};
  let jsonParsed: unknown;
  try {
    if (boundedRaw.length > 0) {
      jsonParsed = JSON.parse(boundedRaw);
      if (jsonParsed && typeof jsonParsed === 'object' && !Array.isArray(jsonParsed)) {
        parsed = jsonParsed as Record<string, unknown>;
      }
    }
  } catch {
    // ignore non-json payload
  }

  if (row.automation_id) {
    const autoRow = services.db.db
      .prepare('SELECT id, agent_id, enabled FROM automations WHERE id = ?')
      .get(String(row.automation_id)) as { id: string; agent_id: string; enabled: number } | undefined;
    if (autoRow && !autoRow.enabled) {
      const pausedAt = Date.now();
      services.db.db
        .prepare(
          `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, 409, 0, ?, 1, 'routine is paused', ?, ?)`,
        )
        .run(uuid(), webhookId, String(row.automation_id), req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), pausedAt);
      sendJson(res, 409, { ok: false, error: 'routine is paused' });
      return;
    }
  }

  if (row.plugin_id) {
    const pluginId = String(row.plugin_id).trim().toLowerCase();
    const plugin = getPluginEngine(services.db).getInstalled(pluginId);
    const nowHook = Date.now();
    if (!plugin || !plugin.enabled) {
      services.db.db
        .prepare(
          `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, 409, 0, ?, 1, 'plugin not found or disabled', ?, ?)`,
        )
        .run(uuid(), webhookId, null, req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), nowHook);
      sendJson(res, 409, { ok: false, error: `plugin not found or disabled: ${pluginId}` });
      return;
    }
    const eventName =
      (row.plugin_event ? String(row.plugin_event).trim() : '') ||
      (typeof parsed.event === 'string' ? parsed.event.trim() : '');
    const declaredEvents = plugin.manifest?.events ?? [];
    if (!eventName || (!declaredEvents.includes(eventName) && !declaredEvents.includes('*'))) {
      services.db.db
        .prepare(
          `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, 403, 0, ?, 1, 'plugin event not declared', ?, ?)`,
        )
        .run(uuid(), webhookId, null, req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), nowHook);
      sendJson(res, 403, { ok: false, error: `event "${eventName}" is not declared in plugin "${pluginId}" manifest.events` });
      return;
    }
    const hookOwnerId = row.owner_user_id
      ? String(row.owner_user_id)
      : row.agent_id
        ? services.db.getAgentRecord(String(row.agent_id))?.ownerUserId
        : services.db.getFirstAdminUser()?.id;
    const out = await services.pluginTriggers.handleEvent({
      pluginId,
      event: eventName,
      ownerUserId: hookOwnerId,
      data: row.agent_id ? { ...parsed, agentId: String(row.agent_id) } : parsed,
    });
    services.db.db
      .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = 200 WHERE id = ?')
      .run(nowHook, webhookId);
    services.db.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, payload_json, received_at_ms)
         VALUES (?, ?, ?, 200, 1, ?, 1, ?, ?)`,
      )
      .run(uuid(), webhookId, null, req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), nowHook);
    sendJson(res, 200, { ...out, triggered: true, pluginId, event: eventName });
    return;
  }

  let dispatchedAgentId: string | null = null;
  if (row.agent_id && row.automation_id) {
    dispatchedAgentId = String(row.agent_id);
    await services.scheduler.triggerNow(dispatchedAgentId, String(row.automation_id), {
      rawBody: boundedRaw,
      ...(jsonParsed !== undefined ? { parsed: jsonParsed } : {}),
      contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
      sourceIp: req.socket.remoteAddress ?? null,
    });
  } else {
    const hookOwnerId = row.owner_user_id
      ? String(row.owner_user_id)
      : services.db.getFirstAdminUser()?.id ?? null;
    let ag = row.agent_id ? services.db.getAgentRecord(String(row.agent_id)) : null;
    if (!row.agent_id && hookOwnerId) {
      const requestedAgentId =
        typeof parsed.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : '';
      if (requestedAgentId) {
        const candidate = services.db.getAgentRecord(requestedAgentId);
        if (candidate && candidate.ownerUserId === hookOwnerId) {
          ag = candidate;
        }
      }
      if (!ag) {
        ag =
          (services.db.db
            .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
            .get(hookOwnerId) as Record<string, unknown> | undefined)
            ? services.db.getAgentRecord(
                String(
                  (
                    services.db.db
                      .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
                      .get(hookOwnerId) as { id: string }
                  ).id,
                ),
              )
            : null;
      }
    }
    if (ag) {
      const rawPrompt =
        typeof parsed.prompt === 'string' && parsed.prompt.trim()
          ? parsed.prompt.trim()
          : typeof parsed.message === 'string' && parsed.message.trim()
            ? parsed.message.trim()
            : typeof parsed.text === 'string' && parsed.text.trim()
              ? parsed.text.trim()
              : `[Webhook "${String(row.name)}" triggered]\n${boundedRaw.length > 0 ? boundedRaw.slice(0, 2000) : '{}'}`;
      services.kernel.sendPrompt({
        agentId: ag.id,
        userId: ag.ownerUserId,
        clientNonce: uuid(),
        prompt: rawPrompt,
        recordHabit: false,
      });
      dispatchedAgentId = ag.id;
    }
  }
  const nowHook = Date.now();
  services.db.db
    .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = 200 WHERE id = ?')
    .run(nowHook, webhookId);
  services.db.db
    .prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, payload_json, received_at_ms)
       VALUES (?, ?, ?, 200, 1, ?, 1, ?, ?)`,
    )
    .run(uuid(), webhookId, row.automation_id ? String(row.automation_id) : null, req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), nowHook);
  sendJson(res, 200, {
    ok: true,
    triggered: true,
    dispatched: Boolean(dispatchedAgentId),
    ...(dispatchedAgentId ? { agentId: dispatchedAgentId } : {}),
  });
}
