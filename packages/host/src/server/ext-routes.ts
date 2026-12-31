import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import {
  deliverOutboundWebhook,
  WEBHOOK_EVENT_NAMES,
} from '../kernel/kernel.js';
import {
  FREE_MODEL_PRESETS,
  quickConnectPreset,
  type QuickConnectBody,
} from '../kernel/model-presets.js';
import type { AutomationScheduler } from '../kernel/scheduler.js';
import { readInboundWebhookHeaders, resolveInboundWebhookHeaders } from '../kernel/scheduler/webhook-headers.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound, readJson, sendJson } from '../util/http.js';
import { newToken, uuid } from '../util/ids.js';
import { assertSafeEndpointUrlSync } from '../util/ssrf.js';
import type { HotReloadResult, HotReloadScope } from './hot-reload.js';

export interface ExtRouteDeps {
  db: HostDatabase;
  auth: AuthService;
  scheduler?: AutomationScheduler;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
}

const VALID_DIRECTIONS = new Set(['outbound', 'inbound', 'both']);

function parseEventsJson(raw: unknown): string[] {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return ['*'];
    }
  }
  if (Array.isArray(raw)) return raw.map(String);
  return ['*'];
}

function mapWebhookRow(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    agentId: r.agent_id ? String(r.agent_id) : null,
    automationId: r.automation_id ? String(r.automation_id) : null,
    name: String(r.name),
    direction: String(r.direction || 'both'),
    targetUrl: String(r.target_url ?? ''),
    events: parseEventsJson(r.events_json),
    enabled: Boolean(r.enabled),
    ...readInboundWebhookHeaders(r),
    inboundUrl: `/webhooks/trigger/${encodeURIComponent(String(r.id))}`,
    lastDeliveryAtMs: r.last_delivery_at_ms !== null && r.last_delivery_at_ms !== undefined ? Number(r.last_delivery_at_ms) : null,
    lastStatus: r.last_status !== null && r.last_status !== undefined ? Number(r.last_status) : null,
    createdAtMs: Number(r.created_at_ms),
  };
}

function assertWebhookAccess(deps: ExtRouteDeps, auth: AuthContext, row: Record<string, unknown>): void {
  if (row.agent_id) {
    deps.auth.assertAgentAccess(auth, String(row.agent_id));
    return;
  }
  if (!auth.hasAdminStepUp && auth.user.role !== 'admin') {
    throw forbidden('admin authorization required for global webhooks');
  }
}

function assertValidWebhookTargetUrl(rawUrl: string, allowLocalhost: boolean): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    assertSafeEndpointUrlSync(trimmed, allowLocalhost);
    return trimmed;
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : 'invalid targetUrl');
  }
}

function normalizeEventsInput(raw: unknown): string[] {
  if (raw === undefined) return [...WEBHOOK_EVENT_NAMES];
  if (!Array.isArray(raw)) throw badRequest('events must be an array of event names');
  const cleaned = raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  return cleaned.length > 0 ? cleaned : [...WEBHOOK_EVENT_NAMES];
}

export async function handleExtRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  deps: ExtRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  /* ---------------------- Free / Starter Model Presets --------------------- */
  if (pathname === '/local/models/presets' && method === 'GET') {
    sendJson(res, 200, { ok: true, presets: FREE_MODEL_PRESETS });
    return true;
  }

  if (pathname === '/local/models/quick-connect' && method === 'POST') {
    if (!auth.hasAdminStepUp && auth.user.role !== 'admin') {
      throw forbidden('admin authorization required');
    }
    const body = (await readJson(req, 64 * 1024)) as QuickConnectBody;
    const result = quickConnectPreset(deps.db, body);
    const reloaded = deps.hotReloadConfig?.('models');
    sendJson(res, 200, {
      ...result,
      pid: reloaded?.pid ?? process.pid,
      uptimeSec: reloaded?.uptimeSec ?? Math.round(process.uptime()),
    });
    return true;
  }

  /* ---------------------------- Client Webhooks ---------------------------- */
  if (pathname === '/local/webhooks' && method === 'GET') {
    const agentId = url.searchParams.get('agentId')?.trim() || '';
    let rows: Record<string, unknown>[];
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
      rows = deps.db.db
        .prepare('SELECT * FROM webhooks WHERE agent_id = ? ORDER BY created_at_ms DESC')
        .all(agentId) as Record<string, unknown>[];
    } else {
      rows = deps.db.db
        .prepare(
          `SELECT w.* FROM webhooks w
           LEFT JOIN agents a ON a.id = w.agent_id
           WHERE (a.owner_user_id = ? OR (w.agent_id IS NULL AND w.owner_user_id = ?))
           ORDER BY w.created_at_ms DESC`,
        )
        .all(auth.user.id, auth.user.id) as Record<string, unknown>[];
    }
    sendJson(res, 200, { ok: true, webhooks: rows.map(mapWebhookRow) });
    return true;
  }

  if (pathname === '/local/webhooks' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw badRequest('name is required');

    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    if (!agentId) {
      throw badRequest('agentId is required for task webhooks');
    }
    deps.auth.assertAgentAccess(auth, agentId);

    if (body.targetUrl !== undefined && body.targetUrl !== null && typeof body.targetUrl !== 'string') {
      throw badRequest('targetUrl must be a string');
    }
    const rawTargetUrl = typeof body.targetUrl === 'string' ? body.targetUrl.trim() : '';
    const direction =
      typeof body.direction === 'string' && body.direction.trim()
        ? body.direction.trim().toLowerCase()
        : rawTargetUrl
          ? 'outbound'
          : 'inbound';
    if (!VALID_DIRECTIONS.has(direction)) {
      throw badRequest("direction must be 'outbound', 'inbound', or 'both'");
    }
    if (direction === 'outbound' && !rawTargetUrl) {
      throw badRequest('targetUrl is required for outbound webhooks');
    }
    const allowLocalhost = auth.user.role === 'admin' || auth.hasAdminStepUp;
    const targetUrl = rawTargetUrl ? assertValidWebhookTargetUrl(rawTargetUrl, allowLocalhost) : '';
    const events = normalizeEventsInput(body.events);
    const enabled = body.enabled !== false ? 1 : 0;
    const { inboundTokenHeader, inboundSignatureHeader } = resolveInboundWebhookHeaders(body);

    const id = uuid();
    const secret = newToken();
    const now = Date.now();
    deps.db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled,
           inbound_token_header, inbound_signature_header, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, agentId, auth.user.id, name, direction, targetUrl, JSON.stringify(events), secret, enabled,
        inboundTokenHeader, inboundSignatureHeader, now);

    const created = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as Record<string, unknown>;
    sendJson(res, 201, {
      ok: true,
      id,
      secret,
      webhook: mapWebhookRow(created),
    });
    return true;
  }

  const webhookLogsMatch = /^\/local\/webhooks\/([^/]+)\/logs$/.exec(pathname);
  if (webhookLogsMatch && method === 'GET') {
    const webhookId = decodeURIComponent(webhookLogsMatch[1]!);
    const row = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw notFound(`webhook not found: ${webhookId}`);
    assertWebhookAccess(deps, auth, row);

    const rows = deps.db.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY received_at_ms DESC LIMIT 100')
      .all(webhookId) as Record<string, unknown>[];
    sendJson(res, 200, {
      ok: true,
      logs: rows.map((r) => ({
        id: String(r.id),
        webhookId: String(r.webhook_id),
        automationId: r.automation_id ? String(r.automation_id) : null,
        statusCode: Number(r.status_code),
        ok: Boolean(r.ok),
        sourceIp: r.source_ip ? String(r.source_ip) : null,
        signatureValid: r.signature_valid !== null && r.signature_valid !== undefined ? Boolean(r.signature_valid) : null,
        latencyMs: r.latency_ms !== null && r.latency_ms !== undefined ? Number(r.latency_ms) : null,
        error: r.error ? String(r.error) : null,
        payloadJson: r.payload_json ? String(r.payload_json) : null,
        receivedAtMs: Number(r.received_at_ms),
      })),
    });
    return true;
  }

  const webhookTestMatch = /^\/local\/webhooks\/([^/]+)\/test$/.exec(pathname);
  if (webhookTestMatch && method === 'POST') {
    const webhookId = decodeURIComponent(webhookTestMatch[1]!);
    const row = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw notFound(`webhook not found: ${webhookId}`);
    assertWebhookAccess(deps, auth, row);

    const body = ((await readJson(req, 32 * 1024).catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (row.target_url) {
      const hookOwnerId = row.owner_user_id
        ? String(row.owner_user_id)
        : row.agent_id
          ? deps.db.getAgentRecord(String(row.agent_id))?.ownerUserId
          : undefined;
      const hookOwnerRole = hookOwnerId ? deps.db.getUserById(hookOwnerId)?.role : undefined;
      const allowLocalhost = hookOwnerRole === 'admin';
      const delivery = await deliverOutboundWebhook(
        deps.db,
        {
          id: webhookId,
          automation_id: row.automation_id,
          target_url: String(row.target_url),
          secret: String(row.secret),
        },
        'test',
        { test: true, webhookId, agentId: row.agent_id ?? null },
        undefined,
        { allowLocalhost },
      );
      sendJson(res, 200, { ok: delivery.ok, delivery });
      return true;
    }

    const deliveryId = uuid();
    const automationId = row.automation_id ? String(row.automation_id) : null;
    const payloadObj =
      body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : { event: 'test', inboundOnly: true };
    const payloadJson = JSON.stringify(payloadObj).slice(0, 16_384);

    const recordInboundDelivery = (statusCode: number, ok: boolean, latencyMs: number, error: string | null) => {
      const ts = Date.now();
      deps.db.db
        .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
        .run(ts, statusCode, webhookId);
      deps.db.db
        .prepare(
          `INSERT INTO webhook_deliveries
           (id, webhook_id, automation_id, status_code, ok, signature_valid, latency_ms, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        )
        .run(deliveryId, webhookId, automationId, statusCode, ok ? 1 : 0, latencyMs, error, payloadJson, ts);
      return { id: deliveryId, webhookId, statusCode, ok, latencyMs, error };
    };

    if (!row.enabled) {
      const delivery = recordInboundDelivery(409, false, 0, 'webhook is disabled');
      sendJson(res, 409, { ok: false, error: 'webhook is disabled', delivery });
      return true;
    }

    if (automationId) {
      const auto = deps.db.db
        .prepare('SELECT id, agent_id, enabled FROM automations WHERE id = ?')
        .get(automationId) as { id: string; agent_id: string; enabled: number } | undefined;
      if (!auto) {
        const delivery = recordInboundDelivery(404, false, 0, 'routine not found');
        sendJson(res, 404, { ok: false, error: 'routine not found', delivery });
        return true;
      }
      if (!auto.enabled) {
        const delivery = recordInboundDelivery(409, false, 0, 'routine is paused');
        sendJson(res, 409, { ok: false, error: 'routine is paused', delivery });
        return true;
      }
    }

    const shouldTrigger = body.trigger !== false;
    const start = Date.now();
    let triggered = false;
    if (shouldTrigger && row.agent_id && automationId && deps.scheduler) {
      try {
        triggered = await deps.scheduler.triggerNow(
          String(row.agent_id),
          automationId,
          { rawBody: payloadJson, parsed: payloadObj, contentType: 'application/json' },
          'webhook-test',
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const latencyMs = Math.max(1, Date.now() - start);
        const delivery = recordInboundDelivery(500, false, latencyMs, errMsg.slice(0, 500));
        sendJson(res, 500, { ok: false, error: errMsg, delivery });
        return true;
      }
      if (!triggered) {
        const latencyMs = Math.max(1, Date.now() - start);
        const delivery = recordInboundDelivery(404, false, latencyMs, 'routine not found');
        sendJson(res, 404, { ok: false, error: 'routine not found', delivery });
        return true;
      }
    }

    const latencyMs = Math.max(1, Date.now() - start);
    const delivery = recordInboundDelivery(200, true, latencyMs, null);
    sendJson(res, 200, {
      ok: true,
      delivery: { ...delivery, triggered },
    });
    return true;
  }

  const webhookItemMatch = /^\/local\/webhooks\/([^/]+)$/.exec(pathname);
  if (webhookItemMatch) {
    const webhookId = decodeURIComponent(webhookItemMatch[1]!);
    const cur = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!cur) throw notFound(`webhook not found: ${webhookId}`);
    assertWebhookAccess(deps, auth, cur);

    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const nextName =
        typeof body.name === 'string' && body.name.trim() ? body.name.trim() : String(cur.name);
      if (body.targetUrl !== undefined && body.targetUrl !== null && typeof body.targetUrl !== 'string') {
        throw badRequest('targetUrl must be a string');
      }
      const allowLocalhost = auth.user.role === 'admin' || auth.hasAdminStepUp;
      const nextTargetUrl =
        typeof body.targetUrl === 'string'
          ? body.targetUrl.trim()
            ? assertValidWebhookTargetUrl(body.targetUrl.trim(), allowLocalhost)
            : ''
          : String(cur.target_url ?? '');
      const nextDirection =
        typeof body.direction === 'string' && body.direction.trim()
          ? body.direction.trim().toLowerCase()
          : String(cur.direction || 'both');
      if (!VALID_DIRECTIONS.has(nextDirection)) {
        throw badRequest("direction must be 'outbound', 'inbound', or 'both'");
      }
      if (nextDirection === 'outbound' && !nextTargetUrl) {
        throw badRequest('targetUrl is required for outbound webhooks');
      }
      const nextEvents =
        body.events !== undefined ? JSON.stringify(normalizeEventsInput(body.events)) : String(cur.events_json ?? '["*"]');
      const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : Number(cur.enabled);
      const { inboundTokenHeader, inboundSignatureHeader } = resolveInboundWebhookHeaders(body, readInboundWebhookHeaders(cur));

      deps.db.db
        .prepare(
          `UPDATE webhooks SET name = ?, direction = ?, target_url = ?, events_json = ?, enabled = ?,
             inbound_token_header = ?, inbound_signature_header = ? WHERE id = ?`,
        )
        .run(nextName, nextDirection, nextTargetUrl, nextEvents, nextEnabled, inboundTokenHeader, inboundSignatureHeader, webhookId);

      const updated = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as Record<string, unknown>;
      sendJson(res, 200, { ok: true, id: webhookId, webhook: mapWebhookRow(updated) });
      return true;
    }

    if (method === 'DELETE') {
      deps.db.db.prepare('DELETE FROM webhooks WHERE id = ?').run(webhookId);
      sendJson(res, 200, { ok: true, id: webhookId });
      return true;
    }
  }

  return false;
}
