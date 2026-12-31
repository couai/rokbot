import { randomBytes } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import type { HostDatabase } from '../../storage/db.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { uuid } from '../../util/ids.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import type { FetchLike } from '../providers/types.js';
import type { AutomationTriggerPayloadContext, AutomationWebhookCredentialResult } from './types.js';
import {
  readInboundWebhookHeaders,
  resolveInboundWebhookHeaders,
  sanitizeWebhookHeaders,
  signWebhookHmac,
  WEBHOOK_BEARER_HEADER,
  type InboundWebhookHeaders,
} from './webhook-headers.js';

const NATIVE_FETCH = globalThis.fetch as unknown as FetchLike;
const NATIVE_DNS_LOOKUP = dns.lookup;

const MAX_WEBHOOK_PAYLOAD_BYTES = 16 * 1024;

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    const res = await fetchFn(target, { ...init, redirect: 'error' });
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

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
      .prepare('SELECT id, secret, enabled FROM webhooks WHERE id = ?')
      .get(auto.webhook_id) as { id: string; secret: string; enabled: number } | undefined;
    if (byId) {
      if (!byId.enabled) {
        db.db.prepare('UPDATE webhooks SET enabled = 1 WHERE id = ?').run(byId.id);
      }
      return { id: byId.id, secret: byId.secret };
    }
  }
  const byAuto = db.db
    .prepare('SELECT id, secret, enabled FROM webhooks WHERE automation_id = ?')
    .get(automationId) as { id: string; secret: string; enabled: number } | undefined;
  if (byAuto) {
    if (!byAuto.enabled) {
      db.db.prepare('UPDATE webhooks SET enabled = 1 WHERE id = ?').run(byAuto.id);
    }
    db.db.prepare('UPDATE automations SET webhook_id = ? WHERE id = ?').run(byAuto.id, automationId);
    return { id: byAuto.id, secret: byAuto.secret };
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
  opts?: { allowLocalhost?: boolean },
): AutomationWebhookCredentialResult {
  let nextTargetUrl = current.targetUrl;
  if (patch.targetUrl !== undefined) {
    const trimmed = patch.targetUrl.trim();
    if (trimmed) {
      assertSafeEndpointUrlSync(trimmed, Boolean(opts?.allowLocalhost));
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

export function prepareOutboundWebhook(
  db: HostDatabase,
  webhookId: string,
  eventName: string,
  payload: unknown,
  opts?: { allowLocalhost?: boolean; lookupFn?: DnsLookupFn; fetchImpl?: FetchLike },
) {
  const row = db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
    | Record<string, unknown>
    | undefined;
  if (!row || !row.enabled || !row.target_url) return null;
  const targetUrl = String(row.target_url);
  const hookOwnerId = row.owner_user_id
    ? String(row.owner_user_id)
    : row.agent_id
      ? db.getAgentRecord(String(row.agent_id))?.ownerUserId
      : undefined;
  const allowLocalhost = opts?.allowLocalhost ?? (hookOwnerId ? db.getUserById(hookOwnerId)?.role === 'admin' : false);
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
  return async () => {
    const activeFetch = opts?.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const isCustomOrMockedFetch = activeFetch !== NATIVE_FETCH;
    const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
    let safeUrl: URL;
    let resolvedAddresses: LookupAddress[] = [];
    if (!isCustomOrMockedFetch || opts?.lookupFn || isMockedDns) {
      const checked = await assertSafeFetchAddresses(targetUrl, allowLocalhost, opts?.lookupFn);
      safeUrl = checked.url;
      resolvedAddresses = checked.addresses;
    } else {
      safeUrl = assertSafeEndpointUrlSync(targetUrl, allowLocalhost);
    }

    const transportFetch: FetchLike = isCustomOrMockedFetch
      ? wrapNoRedirectFetch(activeFetch)
      : (createPinnedFetch(resolvedAddresses, { defaultMethod: 'POST' }) as FetchLike);

    const res = await fetchWithTransientRetry(
      transportFetch,
      safeUrl.toString(),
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
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

export function recordWebhookDelivery(db: HostDatabase, webhookId: string, status: number): void {
  db.db
    .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
    .run(Date.now(), status, webhookId);
}
