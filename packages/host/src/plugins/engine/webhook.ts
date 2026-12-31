import { createHmac } from 'node:crypto';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { fetchWithTransientRetry } from '../../util/fetch-retry.js';
import { uuid } from '../../util/ids.js';
import {
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
} from '../../util/ssrf.js';
import type { InstalledPluginRecord } from '../types.js';

const NATIVE_FETCH = globalThis.fetch as unknown as FetchLike;
const MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024;

export type WebhookResult = {
  ok: boolean;
  statusCode?: number;
  webhookId?: string;
  targetUrl?: string;
  event: string;
  responsePreview?: string;
  error?: string;
};

export type FireWebhook = (
  plugin: InstalledPluginRecord,
  agentId: string,
  args: Record<string, unknown>,
  actorUserId?: string,
) => Promise<WebhookResult>;

export async function fireWebhook(
  db: HostDatabase,
  getFetchImpl: () => FetchLike,
  plugin: InstalledPluginRecord,
  agentId: string,
  args: Record<string, unknown>,
  actorUserId?: string,
): Promise<WebhookResult> {
  const webhookId = typeof args.webhookId === 'string' ? args.webhookId.trim() : '';
  const requestedUrl = typeof args.url === 'string' ? args.url.trim() : '';
  let targetUrl = '';
  let secret = '';
  const eventName = typeof args.event === 'string' && args.event.trim() ? args.event.trim() : 'plugin.webhook';
  const payloadObj =
    args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
      ? (args.payload as Record<string, unknown>)
      : {};
  const callerUser = actorUserId ? db.getUserById(actorUserId) : null;
  const isAdmin = callerUser?.role === 'admin';

  let dbHook: Record<string, unknown> | undefined;
  if (webhookId) {
    dbHook = db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!dbHook) {
      return { ok: false, webhookId, event: eventName, error: `Webhook not found: ${webhookId}` };
    }
    const hookAgentId = dbHook.agent_id ? String(dbHook.agent_id) : null;
    const hookOwnerId = dbHook.owner_user_id ? String(dbHook.owner_user_id) : null;
    if (actorUserId) {
      if (hookAgentId) {
        const hookAgent = db.getAgentRecord(hookAgentId);
        if (!hookAgent || hookAgent.ownerUserId !== actorUserId) {
          return { ok: false, webhookId, event: eventName, error: 'Access denied to target webhook' };
        }
      } else if (hookOwnerId ? hookOwnerId !== actorUserId : !isAdmin) {
        return { ok: false, webhookId, event: eventName, error: 'Access denied to target webhook' };
      }
    }
    if (!dbHook.enabled) {
      return { ok: false, webhookId, event: eventName, error: `Webhook is disabled: ${webhookId}` };
    }
    // Never allow caller-supplied URL override when referencing a DB webhook (prevents secret signing oracle)
    if (requestedUrl && requestedUrl !== String(dbHook.target_url ?? '').trim()) {
      return { ok: false, webhookId, event: eventName, error: 'Cannot override target URL for a registered webhookId' };
    }
    if (typeof dbHook.target_url === 'string') {
      targetUrl = dbHook.target_url.trim();
    }
    if (typeof dbHook.secret === 'string') {
      secret = dbHook.secret;
    }
  } else {
    targetUrl = requestedUrl;
    if (!targetUrl && isAdmin && typeof plugin.config.webhookUrl === 'string') {
      targetUrl = plugin.config.webhookUrl.trim();
    }
    if (isAdmin && typeof plugin.config.secretToken === 'string') {
      secret = plugin.config.secretToken;
    }
  }

  if (!targetUrl) {
    return { ok: false, event: eventName, error: 'No target webhook URL configured or provided' };
  }

  const allowLocalhost = Boolean(isAdmin && plugin.config.allowLocalhost);
  try {
    const { url: parsed, addresses } = await assertSafeFetchAddresses(targetUrl, allowLocalhost);
    const bodyStr = JSON.stringify({
      event: eventName,
      agentId,
      pluginId: plugin.id,
      timestamp: new Date().toISOString(),
      payload: payloadObj,
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'RokBot-Plugin-Webhook/1.0',
      'x-rokbot-event': eventName,
    };
    if (secret) {
      const sig = createHmac('sha256', secret).update(bodyStr).digest('hex');
      headers['x-rokbot-signature-256'] = `sha256=${sig}`;
    }

    const activeFetch = getFetchImpl();
    const isCustomOrMockedFetch = activeFetch !== NATIVE_FETCH;
    const transportFetch: FetchLike = !isCustomOrMockedFetch
      ? (createPinnedFetch(addresses, { defaultMethod: 'POST' }) as FetchLike)
      : activeFetch;

    const started = Date.now();
    const resp = await fetchWithTransientRetry(
      transportFetch,
      parsed.toString(),
      {
        method: 'POST',
        headers,
        body: bodyStr,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      },
      { delaysMs: [350] },
    );
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${resp.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    const { text } = await readBoundedResponseText(resp, MAX_WEBHOOK_RESPONSE_BYTES).catch(() => ({
      text: '',
      truncated: false,
    }));
    const latencyMs = Date.now() - started;

    if (dbHook) {
      const now = Date.now();
      db.db
        .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
        .run(now, resp.status, webhookId);
      db.db
        .prepare(
          `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, latency_ms, error, payload_json, received_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uuid(),
          webhookId,
          dbHook.automation_id ? String(dbHook.automation_id) : null,
          resp.status,
          resp.ok ? 1 : 0,
          latencyMs,
          resp.ok ? null : `HTTP ${resp.status}`,
          bodyStr.slice(0, 4096),
          now,
        );
    }

    return {
      ok: resp.ok,
      statusCode: resp.status,
      ...(webhookId ? { webhookId } : {}),
      targetUrl: parsed.toString(),
      event: eventName,
      responsePreview: text.slice(0, 500),
      ...(!resp.ok ? { error: `Webhook returned HTTP ${resp.status}` } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      ...(webhookId ? { webhookId } : {}),
      targetUrl,
      event: eventName,
      error: msg,
    };
  }
}
