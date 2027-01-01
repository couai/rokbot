import type { IncomingHttpHeaders } from 'node:http';
import {
  LEGACY_WEBHOOK_SIGNATURE_HEADER,
  readInboundWebhookHeaders,
  verifyWebhookBearer,
  verifyWebhookHmac,
  verifyWebhookToken,
  WEBHOOK_BEARER_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from '../../kernel/scheduler/webhook-headers.js';
import { getPluginEngine } from '../../plugins/engine.js';
import { badRequest, HttpError, notFound, readBody, sendJson } from '../../util/http.js';
import { sha256Hex, uuid } from '../../util/ids.js';
import type { RequestContext } from './context.js';

function webhookHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = Object.hasOwn(headers, name) ? headers[name] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

/** Maximum clock skew / replay window for timestamped HMAC webhook requests (5 minutes). */
export const WEBHOOK_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;
/** Bounded capacity for the in-memory inbound webhook replay protection cache. */
export const MAX_WEBHOOK_REPLAY_ENTRIES = 10_000;
const WEBHOOK_AUTH_FAIL_LIMIT = 15;
const WEBHOOK_AUTH_FAIL_WINDOW_MS = 60_000;
const WEBHOOK_AUTH_LOG_LIMIT_PER_IP = 5;
const WEBHOOK_AUTH_LOG_LIMIT_PER_HOOK = 20;

const seenWebhookReplays = new Map<string, number>();

function checkAndRecordWebhookReplay(key: string, nowMs: number, ttlMs: number): boolean {
  for (const [k, exp] of seenWebhookReplays) {
    if (exp <= nowMs) {
      seenWebhookReplays.delete(k);
    } else {
      break;
    }
  }
  const existingExp = seenWebhookReplays.get(key);
  if (existingExp !== undefined && existingExp > nowMs) {
    return false;
  }
  while (seenWebhookReplays.size >= MAX_WEBHOOK_REPLAY_ENTRIES) {
    const oldestKey = seenWebhookReplays.keys().next().value;
    if (oldestKey === undefined) break;
    seenWebhookReplays.delete(oldestKey);
  }
  seenWebhookReplays.set(key, nowMs + ttlMs);
  return true;
}

function truncateUtf8Safe(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function truncateCharsSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function recordRejectedWebhookDelivery(
  ctx: RequestContext,
  webhookId: string,
  row: Record<string, unknown>,
  statusCode: number,
  error: string,
  signatureValid: boolean,
  payloadLog: string | null = null,
): void {
  ctx.services.db.db
    .prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, payload_json, received_at_ms)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      uuid(),
      webhookId,
      row.automation_id ? String(row.automation_id) : null,
      statusCode,
      ctx.req.socket.remoteAddress ?? null,
      signatureValid ? 1 : 0,
      error,
      payloadLog,
      Date.now(),
    );
}

/**
 * Handles inbound webhook triggers (`POST /webhooks/trigger/:id`).
 *
 * Authentication supports:
 * - `Authorization: Bearer <secret>` (or configured custom `inboundTokenHeader`)
 * - Legacy HMAC-SHA256: `x-rokbot-signature-256: sha256=<hex>` (or `x-rokbot-signature`, or configured custom `inboundSignatureHeader`) computed over raw body bytes
 * - Replay-protected HMAC-SHA256: `x-rokbot-timestamp: <epoch_sec_or_ms>` (within ±5 min) and optional
 *   `x-rokbot-nonce: <nonce>`, with HMAC computed over `"<timestamp>.<rawBody>"` (or `"<timestamp>.<nonce>.<rawBody>"`
 *   when `x-rokbot-nonce` is present).
 */
export async function handleInboundWebhook(ctx: RequestContext, webhookId: string): Promise<void> {
  const { req, res, services, rateLimiter } = ctx;
  const row = services.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
    | Record<string, unknown>
    | undefined;
  if (!row || !row.enabled) throw notFound('webhook not found');
  if (row.direction === 'outbound') {
    throw badRequest('webhook is configured as outbound-only');
  }
  const remoteIp = req.socket.remoteAddress ?? 'unknown';
  const authFailKey = `webhook-auth-fail:${webhookId}:${remoteIp}`;
  const preCheck = rateLimiter.peek(authFailKey, WEBHOOK_AUTH_FAIL_LIMIT, WEBHOOK_AUTH_FAIL_WINDOW_MS);
  if (!preCheck.ok) {
    throw new HttpError(429, 'too many failed webhook auth attempts; retry later', {
      'Retry-After': String(preCheck.retryAfterSec),
    });
  }
  const rawBody = await readBody(req, 256 * 1024);
  const { inboundTokenHeader, inboundSignatureHeader } = readInboundWebhookHeaders(row);
  // Custom configuration enables only the specified authentication headers.
  const useDefaults = inboundTokenHeader === null && inboundSignatureHeader === null;
  const tokenName = useDefaults ? WEBHOOK_BEARER_HEADER : inboundTokenHeader;
  const signatureName = useDefaults ? WEBHOOK_SIGNATURE_HEADER : inboundSignatureHeader;
  const token = tokenName ? webhookHeader(req.headers, tokenName) : undefined;
  const sigStr = (signatureName ? webhookHeader(req.headers, signatureName) : undefined)
    ?? (useDefaults ? webhookHeader(req.headers, LEGACY_WEBHOOK_SIGNATURE_HEADER) : undefined);
  const rawTsHeader = req.headers['x-rokbot-timestamp'];
  const tsHeaderStr = Array.isArray(rawTsHeader) ? rawTsHeader[0] : rawTsHeader;
  const rawNonceHeader = req.headers['x-rokbot-nonce'];
  const nonceHeaderStr = Array.isArray(rawNonceHeader) ? rawNonceHeader[0] : rawNonceHeader;

  const secret = String(row.secret);
  const bearerValid = tokenName === WEBHOOK_BEARER_HEADER && verifyWebhookBearer(secret, token);
  // A configured header accepts a shared token or an HMAC of the raw body.
  const customHeaderValid = inboundTokenHeader !== null
    && (verifyWebhookToken(secret, token) || verifyWebhookHmac(secret, rawBody, token));
  const tokenValid = bearerValid || customHeaderValid;
  let hmacValid = false;
  let authError = 'invalid webhook token or HMAC-SHA256 signature';

  if (!tokenValid && signatureName !== null) {
    const hasTsHeader = tsHeaderStr !== undefined;
    const hasNonceHeader = nonceHeaderStr !== undefined;
    if (hasNonceHeader && !hasTsHeader) {
      authError = 'x-rokbot-nonce requires x-rokbot-timestamp';
    } else if (hasTsHeader) {
      const tsTrimmed = tsHeaderStr.trim();
      const nonceTrimmed = hasNonceHeader ? nonceHeaderStr.trim() : '';
      const nowMs = Date.now();
      let tsMs = NaN;
      if (/^\d{1,16}$/.test(tsTrimmed)) {
        const parsedTs = Number(tsTrimmed);
        if (Number.isSafeInteger(parsedTs) && parsedTs > 0) {
          tsMs = parsedTs < 1e12 ? parsedTs * 1000 : parsedTs;
        }
      }
      if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > WEBHOOK_TIMESTAMP_WINDOW_MS) {
        authError = 'expired or invalid x-rokbot-timestamp';
      } else if (hasNonceHeader && (!nonceTrimmed || nonceTrimmed.length > 256 || /[\s\r\n]/.test(nonceTrimmed))) {
        authError = 'invalid x-rokbot-nonce';
      } else {
        const signedPrefix = hasNonceHeader ? `${tsTrimmed}.${nonceTrimmed}.` : `${tsTrimmed}.`;
        const signedPayload = Buffer.concat([Buffer.from(signedPrefix, 'utf8'), rawBody]);
        if (verifyWebhookHmac(secret, signedPayload, sigStr)) {
          const normalizedSig = (sigStr ?? '').trim();
          const cleanSig = normalizedSig.startsWith('sha256=') ? normalizedSig.slice(7).trim() : normalizedSig;
          const replayKey = hasNonceHeader
            ? `${webhookId}:nonce:${nonceTrimmed}`
            : `${webhookId}:ts:${tsTrimmed}:${sha256Hex(cleanSig)}`;
          // A future-dated timestamp up to +WINDOW stays accepted until ts + WINDOW (up to 2*WINDOW from nowMs);
          // using a constant 2 * WINDOW TTL covers the full acceptance span while preserving FIFO expiration order.
          if (!checkAndRecordWebhookReplay(replayKey, nowMs, 2 * WEBHOOK_TIMESTAMP_WINDOW_MS)) {
            authError = 'webhook replay detected';
          } else {
            hmacValid = true;
          }
        }
      }
    } else {
      hmacValid = verifyWebhookHmac(secret, rawBody, sigStr);
    }
  }

  if (!tokenValid && !hmacValid) {
    rateLimiter.consumeOrThrow(
      authFailKey,
      WEBHOOK_AUTH_FAIL_LIMIT,
      WEBHOOK_AUTH_FAIL_WINDOW_MS,
      'too many failed webhook auth attempts; retry later',
    );
    const shouldLogIp = rateLimiter.check(
      `webhook-auth-log:${webhookId}:${remoteIp}`,
      WEBHOOK_AUTH_LOG_LIMIT_PER_IP,
      WEBHOOK_AUTH_FAIL_WINDOW_MS,
    ).ok;
    const shouldLogHook = shouldLogIp
      ? rateLimiter.check(
          `webhook-auth-log-hook:${webhookId}`,
          WEBHOOK_AUTH_LOG_LIMIT_PER_HOOK,
          WEBHOOK_AUTH_FAIL_WINDOW_MS,
        ).ok
      : false;
    if (shouldLogHook) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 401, authError, false);
    }
    throw new HttpError(401, authError);
  }

  // Parse the full bounded body (up to 256 KiB) BEFORE truncating derived prompt/log strings.
  const rawText = rawBody.toString('utf8');
  let parsed: Record<string, unknown> = {};
  let jsonParsed: unknown;
  try {
    if (rawText.length > 0) {
      jsonParsed = JSON.parse(rawText);
      if (jsonParsed && typeof jsonParsed === 'object' && !Array.isArray(jsonParsed)) {
        parsed = jsonParsed as Record<string, unknown>;
      }
    }
  } catch {
    // ignore non-json payload
  }
  const boundedRaw = truncateUtf8Safe(rawBody, 16 * 1024);
  const deliveryPayloadLog = truncateCharsSafe(rawText, 4096);

  if (row.automation_id) {
    const autoRow = services.db.db
      .prepare('SELECT id, agent_id, enabled FROM automations WHERE id = ?')
      .get(String(row.automation_id)) as { id: string; agent_id: string; enabled: number } | undefined;
    if (autoRow && !autoRow.enabled) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 409, 'routine is paused', true, deliveryPayloadLog);
      sendJson(res, 409, { ok: false, error: 'routine is paused' });
      return;
    }
  }

  if (row.plugin_id) {
    const pluginId = String(row.plugin_id).trim().toLowerCase();
    const plugin = getPluginEngine(services.db).getInstalled(pluginId);
    const nowHook = Date.now();
    if (!plugin || !plugin.enabled) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 409, 'plugin not found or disabled', true, deliveryPayloadLog);
      sendJson(res, 409, { ok: false, error: `plugin not found or disabled: ${pluginId}` });
      return;
    }
    const eventName =
      (row.plugin_event ? String(row.plugin_event).trim() : '') ||
      (typeof parsed.event === 'string' ? parsed.event.trim() : '');
    const declaredEvents = plugin.manifest?.events ?? [];
    if (!eventName || (!declaredEvents.includes(eventName) && !declaredEvents.includes('*'))) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 403, 'plugin event not declared', true, deliveryPayloadLog);
      sendJson(res, 403, { ok: false, error: `event "${eventName}" is not declared in plugin "${pluginId}" manifest.events` });
      return;
    }
    const rowAgentId = row.agent_id ? String(row.agent_id).trim() : '';
    const configuredOwnerId = row.owner_user_id ? String(row.owner_user_id).trim() : '';
    const parsedAgentId = typeof parsed.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : '';
    if (!rowAgentId && parsedAgentId) {
      const ownerUser = configuredOwnerId ? services.db.getUserById(configuredOwnerId) : null;
      const canAccess = Boolean(
        configuredOwnerId &&
          ownerUser &&
          services.db.canUserAccessAgent(configuredOwnerId, ownerUser.role, parsedAgentId),
      );
      if (!canAccess) {
        recordRejectedWebhookDelivery(ctx, webhookId, row, 403, 'webhook agentId access denied', true, deliveryPayloadLog);
        sendJson(res, 403, { ok: false, error: 'access denied to target agentId' });
        return;
      }
    }
    if (!rowAgentId && !configuredOwnerId && (eventName === 'bot.wake' || eventName === 'trigger.register' || eventName === 'watch_request')) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 403, 'webhook owner required', true, deliveryPayloadLog);
      sendJson(res, 403, { ok: false, error: 'webhook owner is required for plugin wake/trigger events' });
      return;
    }
    const hookOwnerId = configuredOwnerId
      ? configuredOwnerId
      : rowAgentId
        ? services.db.getAgentRecord(rowAgentId)?.ownerUserId
        : services.db.getFirstAdminUser()?.id;
    const eventData: Record<string, unknown> = rowAgentId
      ? { ...parsed, agentId: rowAgentId }
      : parsedAgentId
        ? { ...parsed, agentId: parsedAgentId }
        : (() => {
            const copy = { ...parsed };
            delete copy.agentId;
            return copy;
          })();
    const out = await services.pluginTriggers.handleEvent({
      pluginId,
      event: eventName,
      ownerUserId: hookOwnerId,
      data: eventData,
    });
    services.db.db
      .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = 200 WHERE id = ?')
      .run(nowHook, webhookId);
    services.db.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, payload_json, received_at_ms)
         VALUES (?, ?, ?, 200, 1, ?, 1, ?, ?)`,
      )
      .run(uuid(), webhookId, null, req.socket.remoteAddress ?? null, deliveryPayloadLog, nowHook);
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
    }, 'webhook');
  } else {
    const targetAgentId = row.agent_id ? String(row.agent_id).trim() : '';
    if (!targetAgentId) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 400, 'webhook requires configured agent_id', true, deliveryPayloadLog);
      throw badRequest('webhook requires configured agent_id');
    }
    const ag = services.db.getAgentRecord(targetAgentId);
    if (!ag) {
      recordRejectedWebhookDelivery(ctx, webhookId, row, 404, 'webhook target agent not found', true, deliveryPayloadLog);
      throw notFound('webhook target agent not found');
    }
    const rawPrompt =
      typeof parsed.prompt === 'string' && parsed.prompt.trim()
        ? parsed.prompt.trim()
        : typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : typeof parsed.text === 'string' && parsed.text.trim()
            ? parsed.text.trim()
            : `[Webhook "${String(row.name)}" triggered]\n${boundedRaw.length > 0 ? truncateCharsSafe(boundedRaw, 2000) : '{}'}`;
    services.kernel.sendPrompt({
      agentId: ag.id,
      userId: ag.ownerUserId,
      clientNonce: uuid(),
      prompt: rawPrompt,
      recordHabit: false,
      role: 'automation',
    });
    dispatchedAgentId = ag.id;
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
    .run(uuid(), webhookId, row.automation_id ? String(row.automation_id) : null, req.socket.remoteAddress ?? null, deliveryPayloadLog, nowHook);
  sendJson(res, 200, {
    ok: true,
    triggered: true,
    dispatched: Boolean(dispatchedAgentId),
    ...(dispatchedAgentId ? { agentId: dispatchedAgentId } : {}),
  });
}
