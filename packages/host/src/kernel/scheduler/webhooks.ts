import { randomBytes } from 'node:crypto';
import type { HostDatabase } from '../../storage/db.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { uuid } from '../../util/ids.js';
import type { AutomationTriggerPayloadContext, AutomationWebhookCredentialResult } from './types.js';
import {
  readInboundWebhookHeaders,
  resolveInboundWebhookHeaders,
  sanitizeWebhookHeaders,
  signWebhookHmac,
  WEBHOOK_BEARER_HEADER,
  type InboundWebhookHeaders,
} from './webhook-headers.js';

const MAX_WEBHOOK_PAYLOAD_BYTES = 16 * 1024;

interface WebhookMetadata extends InboundWebhookHeaders {
  targetUrl: string;
  headers: Record<string, string>;
}

export type WebhookConfigPatch = {
  targetUrl?: string;
  headers?: Record<string, string>;
  rotateSecret?: boolean;
  inboundTokenHeader?: unknown;
  inboundSignatureHeader?: unknown;
};

export function formatPayloadContextSummary(ctx?: AutomationTriggerPayloadContext | string): string {
  if (!ctx) return '';
  let text = '';
  if (typeof ctx === 'string') {
    text = ctx.trim();
  } else if (ctx.parsed !== undefined && ctx.parsed !== null) {
    if (typeof ctx.parsed === 'object' && !Array.isArray(ctx.parsed) && Object.keys(ctx.parsed as Record<string, unknown>).length === 0) {
      text = (ctx.rawBody ?? '').trim();
    } else {
      text = JSON.stringify(ctx.parsed, null, 2);
    }
  } else if (typeof ctx.rawBody === 'string') {
    text = ctx.rawBody.trim();
  }
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') > MAX_WEBHOOK_PAYLOAD_BYTES) {
    text = Buffer.from(text, 'utf8').subarray(0, MAX_WEBHOOK_PAYLOAD_BYTES).toString('utf8');
  }
  return text;
}

export function findWebhookAutomation(db: HostDatabase, agentId: string, automationId: string) {
  return db.db
    .prepare('SELECT id, name FROM automations WHERE id = ? AND agent_id = ?')
    .get(automationId, agentId) as { id: string; name: string } | undefined;
}

export function ensureInboundWebhookRow(
  db: HostDatabase,
  agentId: string,
  automationId: string,
  name: string,
): { id: string; secret: string } {
  const auto = db.db
    .prepare('SELECT webhook_id FROM automations WHERE id = ? AND agent_id = ?')
    .get(automationId, agentId) as { webhook_id?: string | null } | undefined;
  if (auto?.webhook_id) {
    const byId = db.db
      .prepare('SELECT id, secret FROM webhooks WHERE id = ?')
      .get(auto.webhook_id) as { id: string; secret: string } | undefined;
    if (byId) return byId;
  }
  const byAuto = db.db
    .prepare('SELECT id, secret FROM webhooks WHERE automation_id = ?')
    .get(automationId) as { id: string; secret: string } | undefined;
  if (byAuto) {
    db.db.prepare('UPDATE automations SET webhook_id = ? WHERE id = ?').run(byAuto.id, automationId);
    return byAuto;
  }

  const now = Date.now();
  const webhookId = uuid();
  const secret = randomBytes(32).toString('hex');
  const tx = db.db.transaction(() => {
    db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, automation_id, name, direction, target_url, secret, enabled, created_at_ms)
           VALUES (?, ?, ?, ?, 'inbound', '', ?, 1, ?)`,
      )
      .run(webhookId, agentId, automationId, `${name} webhook`, secret, now);
    db.db.prepare('UPDATE automations SET webhook_id = ? WHERE id = ?').run(webhookId, automationId);
  });
  tx();
  return { id: webhookId, secret };
}

export function readWebhookMeta(db: HostDatabase, webhookId: string): WebhookMetadata {
  try {
    const row = db.db
      .prepare('SELECT target_url, headers_json, inbound_token_header, inbound_signature_header FROM webhooks WHERE id = ?')
      .get(webhookId) as Record<string, unknown> | undefined;
    const targetUrl = typeof row?.target_url === 'string' ? row.target_url : '';
    let headers: Record<string, string> = {};
    if (typeof row?.headers_json === 'string' && row.headers_json.trim()) {
      try {
        headers = sanitizeWebhookHeaders(JSON.parse(row.headers_json));
      } catch {
        headers = {};
      }
    }
    return { targetUrl, headers, ...readInboundWebhookHeaders(row) };
  } catch {
    return { targetUrl: '', headers: {}, ...readInboundWebhookHeaders() };
  }
}

export function webhookCredential(
  automationId: string,
  hook: { id: string; secret: string },
  meta: WebhookMetadata,
): AutomationWebhookCredentialResult {
  const url = `/webhooks/trigger/${hook.id}`;
  const tokenName = meta.inboundTokenHeader ?? WEBHOOK_BEARER_HEADER;
  const header = !meta.inboundTokenHeader && meta.inboundSignatureHeader
    ? `${meta.inboundSignatureHeader}: sha256=<HMAC>`
    : tokenName === WEBHOOK_BEARER_HEADER
      ? `Authorization: Bearer ${hook.secret}`
      : `${tokenName}: ${hook.secret}`;
  return {
    automationId,
    webhookId: hook.id,
    url,
    webhookUrl: url,
    ...meta,
    secret: hook.secret,
    key: hook.secret,
    header,
    hasSecret: true,
  };
}

export function updateWebhookConfig(
  db: HostDatabase,
  automationId: string,
  hook: { id: string; secret: string },
  current: WebhookMetadata,
  patch: WebhookConfigPatch,
): AutomationWebhookCredentialResult {
  let nextTargetUrl = current.targetUrl;
  if (patch.targetUrl !== undefined) {
    const trimmed = patch.targetUrl.trim();
    if (trimmed) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error('targetUrl must be a valid http(s) URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('targetUrl must use http:// or https://');
      }
    }
    nextTargetUrl = trimmed;
  }

  const nextHeaders =
    patch.headers !== undefined ? sanitizeWebhookHeaders(patch.headers) : current.headers;
  const nextSecret = patch.rotateSecret ? randomBytes(32).toString('hex') : hook.secret;
  const authHeaders = resolveInboundWebhookHeaders(patch, current);

  db.db
    .prepare(`UPDATE webhooks SET target_url = ?, headers_json = ?, secret = ?,
      inbound_token_header = ?, inbound_signature_header = ? WHERE id = ?`)
    .run(nextTargetUrl, JSON.stringify(nextHeaders), nextSecret, authHeaders.inboundTokenHeader,
      authHeaders.inboundSignatureHeader, hook.id);

  return webhookCredential(automationId, { id: hook.id, secret: nextSecret }, {
    targetUrl: nextTargetUrl,
    headers: nextHeaders,
    ...authHeaders,
  });
}

export function prepareOutboundWebhook(db: HostDatabase, webhookId: string, eventName: string, payload: unknown) {
  const row = db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
    | Record<string, unknown>
    | undefined;
  if (!row || !row.enabled || !row.target_url) return null;
  const body = JSON.stringify({ event: eventName, payload, timestampMs: Date.now() });
  const sig = signWebhookHmac(String(row.secret), body);
  let customHeaders: Record<string, string> = {};
  if (typeof row.headers_json === 'string' && row.headers_json.trim()) {
    try {
      customHeaders = sanitizeWebhookHeaders(JSON.parse(row.headers_json));
    } catch {
      customHeaders = {};
    }
  }
  // Keep request preparation outside the delivery error handler.
  return () => fetchWithTransientRetry(
    globalThis.fetch,
    String(row.target_url),
    {
      method: 'POST',
      headers: {
        ...customHeaders,
        'Content-Type': 'application/json',
        'x-rokbot-signature-256': `sha256=${sig}`,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    },
    { delaysMs: [350] },
  );
}

export function recordWebhookDelivery(db: HostDatabase, webhookId: string, status: number): void {
  db.db
    .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
    .run(Date.now(), status, webhookId);
}
