import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import type { HostDatabase } from '../storage/db.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../util/ssrf.js';
import { uuid } from '../util/ids.js';
import type { FetchLike } from './providers/types.js';
import { signWebhookHmac } from './scheduler.js';

const NATIVE_FETCH = globalThis.fetch as unknown as FetchLike;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024;

function isCustomFetchImpl(fetchImpl: FetchLike | undefined): boolean {
  return Boolean(
    fetchImpl &&
      fetchImpl !== (globalThis.fetch as unknown as FetchLike) &&
      fetchImpl !== NATIVE_FETCH,
  );
}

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

export const WEBHOOK_EVENT_NAMES = [
  'message.created',
  'reply.completed',
  'approval.requested',
  'task.completed',
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENT_NAMES)[number] | 'test';

export function validateWebhookTargetUrl(
  rawUrl: string,
  opts?: { allowLocalhost?: boolean; lookupFn?: DnsLookupFn },
): { ok: true; url: URL } | { ok: false; reason: string } {
  try {
    const parsed = assertSafeEndpointUrlSync(rawUrl, Boolean(opts?.allowLocalhost));
    return { ok: true, url: parsed };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'invalid webhook targetUrl' };
  }
}

export async function deliverOutboundWebhook(
  db: HostDatabase,
  hook: { id: string; automation_id?: unknown; target_url: string; secret: string },
  eventName: string,
  payload: unknown,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  opts?: { allowLocalhost?: boolean; lookupFn?: DnsLookupFn },
): Promise<{
  id: string;
  webhookId: string;
  statusCode: number;
  ok: boolean;
  latencyMs: number;
  error: string | null;
}> {
  const started = Date.now();
  const deliveryId = uuid();
  const automationId = hook.automation_id ? String(hook.automation_id) : null;
  const payloadPreview = JSON.stringify({ event: eventName, payload }).slice(0, 4096);

  const allowLocalhost = Boolean(opts?.allowLocalhost);
  const customFetch = isCustomFetchImpl(fetchImpl);
  const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;
  let check: { ok: true; url: URL; addresses: LookupAddress[] } | { ok: false; reason: string };
  try {
    if (!customFetch || opts?.lookupFn || isMockedDns) {
      const safe = await assertSafeFetchAddresses(hook.target_url, allowLocalhost, opts?.lookupFn);
      check = { ok: true, url: safe.url, addresses: safe.addresses };
    } else {
      const safeUrl = assertSafeEndpointUrlSync(hook.target_url, allowLocalhost);
      check = { ok: true, url: safeUrl, addresses: [] };
    }
  } catch (err) {
    check = { ok: false, reason: err instanceof Error ? err.message : 'blocked webhook URL' };
  }
  if (!check.ok) {
    const now = Date.now();
    const latencyMs = Math.max(1, now - started);
    if (db.db.open) {
      db.db
        .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
        .run(now, 0, hook.id);
      db.db
        .prepare(
          `INSERT INTO webhook_deliveries
           (id, webhook_id, automation_id, status_code, ok, signature_valid, latency_ms, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
        )
        .run(deliveryId, hook.id, automationId, latencyMs, check.reason, payloadPreview, now);
    }
    return { id: deliveryId, webhookId: hook.id, statusCode: 0, ok: false, latencyMs, error: check.reason };
  }

  const bodyStr = JSON.stringify({
    id: deliveryId,
    event: eventName,
    timestampMs: started,
    payload,
  });
  const sig = signWebhookHmac(hook.secret, bodyStr);

  let statusCode = 0;
  let ok = false;
  let error: string | null = null;

  try {
    const transportFetch: FetchLike = customFetch
      ? wrapNoRedirectFetch(fetchImpl)
      : (createPinnedFetch(check.addresses, { defaultMethod: 'POST' }) as FetchLike);
    const res = await transportFetch(check.url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RokBot-Event': eventName,
        'X-RokBot-Signature': `sha256=${sig}`,
        'X-RokBot-Signature-256': `sha256=${sig}`,
        'X-RokBot-Delivery': deliveryId,
      },
      body: bodyStr,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    await readBoundedResponseText(res, MAX_WEBHOOK_RESPONSE_BYTES).catch(() => ({
      text: '',
      truncated: false,
    }));
    statusCode = res.status;
    ok = res.ok;
    if (!ok) {
      error = `Outbound delivery returned status ${statusCode}`;
    }
  } catch (err) {
    statusCode = 0;
    ok = false;
    error = err instanceof Error ? err.message : String(err);
  }

  const finished = Date.now();
  const latencyMs = Math.max(1, finished - started);
  if (db.db.open) {
    try {
      db.db
        .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
        .run(finished, statusCode, hook.id);
      db.db
        .prepare(
          `INSERT INTO webhook_deliveries
           (id, webhook_id, automation_id, status_code, ok, signature_valid, latency_ms, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        )
        .run(deliveryId, hook.id, automationId, statusCode, ok ? 1 : 0, latencyMs, error, payloadPreview, finished);
    } catch {
      // ignore if webhook row was concurrently deleted or DB closed
    }
  }

  return { id: deliveryId, webhookId: hook.id, statusCode, ok, latencyMs, error };
}

interface WebhookDispatcherDeps {
  db: HostDatabase;
  webhookFetchImpl: FetchLike | undefined;
}

export class WebhookDispatcher {
  private readonly pendingWebhooks = new Set<Promise<void>>();

  constructor(private readonly deps: WebhookDispatcherDeps) {}

  emitWebhookEvent(agentId: string | null, eventName: WebhookEventName, payload: Record<string, unknown>): void {
    if (!this.deps.db.db.open) return;
    let rows: Record<string, unknown>[] = [];
    try {
      rows = agentId
        ? (this.deps.db.db
            .prepare(
              `SELECT id, agent_id, owner_user_id, automation_id, target_url, secret, direction, events_json
               FROM webhooks
               WHERE enabled = 1
                 AND target_url != ''
                 AND (direction IS NULL OR direction IN ('outbound', 'both'))
                 AND (agent_id IS NULL OR agent_id = ?)`,
            )
            .all(agentId) as Record<string, unknown>[])
        : (this.deps.db.db
            .prepare(
              `SELECT id, agent_id, owner_user_id, automation_id, target_url, secret, direction, events_json
               FROM webhooks
               WHERE enabled = 1
                 AND target_url != ''
                 AND (direction IS NULL OR direction IN ('outbound', 'both'))
                 AND agent_id IS NULL`,
            )
            .all() as Record<string, unknown>[]);
    } catch {
      return;
    }

    for (const row of rows) {
      let subscribed: string[] = [];
      try {
        const parsed = JSON.parse(String(row.events_json ?? '["*"]'));
        if (Array.isArray(parsed)) subscribed = parsed.map(String);
      } catch {
        subscribed = ['*'];
      }
      if (subscribed.length > 0 && !subscribed.includes('*') && !subscribed.includes(eventName)) {
        continue;
      }

      const hookOwnerId = row.owner_user_id
        ? String(row.owner_user_id)
        : row.agent_id
          ? this.deps.db.getAgentRecord(String(row.agent_id))?.ownerUserId
          : undefined;
      const allowLocalhost = hookOwnerId ? this.deps.db.getUserById(hookOwnerId)?.role === 'admin' : false;
      const p = deliverOutboundWebhook(
        this.deps.db,
        {
          id: String(row.id),
          automation_id: row.automation_id,
          target_url: String(row.target_url),
          secret: String(row.secret),
        },
        eventName,
        payload,
        this.deps.webhookFetchImpl,
        { allowLocalhost },
      )
        .then(() => undefined, () => undefined)
        .finally(() => {
          this.pendingWebhooks.delete(p);
        });
      this.pendingWebhooks.add(p);
    }
  }

  async drainWebhooks(): Promise<void> {
    while (this.pendingWebhooks.size > 0) {
      await Promise.allSettled([...this.pendingWebhooks]);
    }
  }
}
