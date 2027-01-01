import path from 'node:path';
import { parseAcceptLanguageHeader } from '@rokbot/protocol';
import { deliverOutboundWebhook } from '../../../kernel/kernel.js';
import { readInboundWebhookHeaders, resolveInboundWebhookHeaders } from '../../../kernel/scheduler/webhook-headers.js';
import { getPluginEngine } from '../../../plugins/engine.js';
import { badRequest, forbidden, HttpError, notFound, readJson, sendJson } from '../../../util/http.js';
import {
  DEFAULT_SUGGESTIONS_SETTINGS,
  normalizeQuickPhrasesList,
  validateSuggestionPromptInput,
} from '../local/helpers.js';
import { newToken, uuid } from '../../../util/ids.js';
import { assertSafeEndpointUrlSync } from '../../../util/ssrf.js';
import { HOST_BOOT_ID, HOST_VERSION } from '../../rpc.js';
import type { AdminRouteContext } from './context.js';

function assertValidWebhookTargetUrl(rawUrl: string, allowLocalhost: boolean): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    assertSafeEndpointUrlSync(trimmed, allowLocalhost);
    return trimmed;
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : 'invalid webhook targetUrl');
  }
}

const MAX_INVITE_TOKENS = 500;

function isInviteExpiredRevokedOrExhausted(inv: Record<string, unknown>, nowMs: number): boolean {
  if (inv.revokedAtMs) return true;
  const exp = typeof inv.expiresAtMs === 'number' ? inv.expiresAtMs : Number(inv.expiresAtMs ?? 0);
  if (Number.isFinite(exp) && exp > 0 && exp <= nowMs) return true;
  const maxUses = typeof inv.maxUses === 'number' && inv.maxUses > 0 ? inv.maxUses : 1;
  const uses = typeof inv.uses === 'number' && inv.uses > 0 ? inv.uses : 0;
  return uses >= maxUses;
}

function pruneInviteTokens(
  invites: Record<string, unknown>[],
  nowMs: number,
  preserveId?: string,
  maxCount = MAX_INVITE_TOKENS,
): Record<string, unknown>[] {
  const filtered = invites.filter((inv) => {
    if (preserveId && inv.id === preserveId) return true;
    return !isInviteExpiredRevokedOrExhausted(inv, nowMs);
  });
  if (filtered.length <= maxCount) return filtered;
  if (!preserveId) return filtered.slice(0, maxCount);
  const preserved = filtered.find((inv) => inv.id === preserveId);
  if (!preserved) return filtered.slice(0, maxCount);
  const head = filtered.slice(0, maxCount);
  if (head.some((inv) => inv.id === preserveId)) return head;
  return [...head.slice(0, maxCount - 1), preserved];
}

function assertAdminWebhookAccess(
  ctx: Pick<AdminRouteContext, 'auth' | 'deps'>,
  hook: { agent_id?: unknown; owner_user_id?: unknown },
): void {
  if (hook.agent_id != null) {
    ctx.deps.auth.assertAgentAccess(ctx.auth, String(hook.agent_id));
    return;
  }
  if (hook.owner_user_id != null && String(hook.owner_user_id) !== ctx.auth.user.id) {
    throw forbidden('access denied to webhook');
  }
}

export async function handleAdminWebhooksNetworkUpdatesRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  if (sub === '/webhooks' && method === 'GET') {
    const ownedAgentIds = new Set(deps.db.listOwnedAgentRecords(auth.user.id).map((a) => a.id));
    const rows = (
      deps.db.db
        .prepare(`SELECT id, agent_id, owner_user_id, automation_id, name, direction, target_url, events_json, plugin_id, plugin_event,
          enabled, last_delivery_at_ms, last_status, created_at_ms, inbound_token_header, inbound_signature_header
          FROM webhooks ORDER BY created_at_ms DESC`)
        .all() as Record<string, unknown>[]
    ).filter((w) =>
      w.agent_id == null
        ? w.owner_user_id == null || String(w.owner_user_id) === auth.user.id
        : ownedAgentIds.has(String(w.agent_id)),
    );
    const webhooks = rows.map(({ inbound_token_header, inbound_signature_header, owner_user_id: _ownerUserId, ...row }) => ({
      ...row,
      ...readInboundWebhookHeaders({ inbound_token_header, inbound_signature_header }),
    }));
    sendJson(res, 200, { ok: true, webhooks });
    return true;
  }

  if (sub === '/webhooks' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const id = uuid();
    const secret = newToken();
    const name = String(body.name ?? 'Webhook');
    if (body.targetUrl !== undefined && body.targetUrl !== null && typeof body.targetUrl !== 'string') {
      throw badRequest('targetUrl must be a string');
    }
    const targetUrl = assertValidWebhookTargetUrl(
      typeof body.targetUrl === 'string' ? body.targetUrl : '',
      auth.user.role === 'admin',
    );
    const agentId = typeof body.agentId === 'string' && body.agentId ? body.agentId : null;
    if (agentId) deps.auth.assertAgentAccess(auth, agentId);
    const direction =
      body.direction === 'outbound' || body.direction === 'inbound' || body.direction === 'both'
        ? body.direction
        : targetUrl
          ? 'both'
          : 'inbound';
    const eventsJson = Array.isArray(body.events)
      ? JSON.stringify(body.events.map(String))
      : JSON.stringify(['*']);
    const pluginId = typeof body.pluginId === 'string' && body.pluginId.trim() ? body.pluginId.trim().toLowerCase() : null;
    const pluginEvent = typeof body.pluginEvent === 'string' && body.pluginEvent.trim() ? body.pluginEvent.trim() : null;
    if (pluginId) {
      const plugin = getPluginEngine(deps.db).getInstalled(pluginId);
      if (!plugin) {
        throw badRequest(`unknown pluginId: ${pluginId}`);
      }
      if (pluginEvent) {
        const declared = plugin.manifest?.events ?? [];
        if (!declared.includes(pluginEvent) && !declared.includes('*')) {
          throw badRequest(`plugin "${pluginId}" does not declare event "${pluginEvent}"`);
        }
      }
    }
    const authHeaders = resolveInboundWebhookHeaders(body);
    deps.db.db
      .prepare(`INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, plugin_id,
        plugin_event, secret, enabled, inbound_token_header, inbound_signature_header, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
      .run(id, agentId, auth.user.id, name, direction, targetUrl, eventsJson, pluginId, pluginEvent, secret,
        authHeaders.inboundTokenHeader, authHeaders.inboundSignatureHeader, Date.now());
    sendJson(res, 201, { ok: true, id, secret, ...authHeaders, ...(pluginId ? { pluginId } : {}), ...(pluginEvent ? { pluginEvent } : {}) });
    return true;
  }

  const webhookLogsMatch = /^\/webhooks\/([^/]+)\/logs$/.exec(sub);
  if (webhookLogsMatch && method === 'GET') {
    const webhookId = decodeURIComponent(webhookLogsMatch[1]!);
    const hook = deps.db.db.prepare('SELECT id, agent_id, owner_user_id FROM webhooks WHERE id = ?').get(webhookId) as
      | { id: string; agent_id?: string | null; owner_user_id?: string | null }
      | undefined;
    if (!hook) throw notFound(`webhook not found: ${webhookId}`);
    assertAdminWebhookAccess(ctx, hook);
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
        receivedAtMs: Number(r.received_at_ms),
      })),
    });
    return true;
  }

  const webhookTestMatch = /^\/webhooks\/([^/]+)\/test$/.exec(sub);
  if (webhookTestMatch && method === 'POST') {
    const webhookId = decodeURIComponent(webhookTestMatch[1]!);
    const hook = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!hook) throw notFound(`webhook not found: ${webhookId}`);
    assertAdminWebhookAccess(ctx, hook);
    if (hook.target_url) {
      const hookOwnerId = hook.owner_user_id
        ? String(hook.owner_user_id)
        : hook.agent_id
          ? deps.db.getAgentRecord(String(hook.agent_id))?.ownerUserId
          : auth.user.id;
      const hookOwnerRole = hookOwnerId ? deps.db.getUserById(hookOwnerId)?.role : 'admin';
      const delivery = await deliverOutboundWebhook(
        deps.db,
        {
          id: webhookId,
          automation_id: hook.automation_id,
          target_url: String(hook.target_url),
          secret: String(hook.secret),
        },
        'test',
        { test: true },
        undefined,
        { allowLocalhost: hookOwnerRole === 'admin' },
      );
      sendJson(res, 200, { ok: delivery.ok, delivery });
      return true;
    }
    const start = Date.now();
    deps.db.db
      .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = 200 WHERE id = ?')
      .run(start, webhookId);
    const deliveryId = uuid();
    deps.db.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, signature_valid, latency_ms, error, received_at_ms)
         VALUES (?, ?, ?, 200, 1, 1, 1, NULL, ?)`,
      )
      .run(deliveryId, webhookId, hook.automation_id ? String(hook.automation_id) : null, start);
    sendJson(res, 200, { ok: true, delivery: { id: deliveryId, webhookId, statusCode: 200, ok: true, latencyMs: 1, error: null } });
    return true;
  }

  const webhookItemMatch = /^\/webhooks\/([^/]+)$/.exec(sub);
  if (webhookItemMatch) {
    const webhookId = decodeURIComponent(webhookItemMatch[1]!);
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const cur = deps.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as Record<string, unknown> | undefined;
      if (!cur) throw notFound(`webhook not found: ${webhookId}`);
      assertAdminWebhookAccess(ctx, cur);
      const authHeaders = resolveInboundWebhookHeaders(body, readInboundWebhookHeaders(cur));
      let nextTargetUrl = String(cur.target_url ?? '');
      if (body.targetUrl !== undefined) {
        if (body.targetUrl !== null && typeof body.targetUrl !== 'string') {
          throw badRequest('targetUrl must be a string');
        }
        const hookOwnerId = cur.owner_user_id
          ? String(cur.owner_user_id)
          : cur.agent_id
            ? deps.db.getAgentRecord(String(cur.agent_id))?.ownerUserId
            : auth.user.id;
        const hookOwnerRole = hookOwnerId ? deps.db.getUserById(hookOwnerId)?.role : auth.user.role;
        nextTargetUrl = assertValidWebhookTargetUrl(
          typeof body.targetUrl === 'string' ? body.targetUrl : '',
          hookOwnerRole === 'admin',
        );
      }
      deps.db.db
        .prepare(`UPDATE webhooks SET name = ?, target_url = ?, enabled = ?,
           inbound_token_header = ?, inbound_signature_header = ? WHERE id = ?`)
        .run(
          typeof body.name === 'string' ? body.name : String(cur.name),
          nextTargetUrl,
          body.enabled !== undefined ? (body.enabled ? 1 : 0) : Number(cur.enabled),
          authHeaders.inboundTokenHeader,
          authHeaders.inboundSignatureHeader,
          webhookId,
        );
      sendJson(res, 200, { ok: true, id: webhookId, ...authHeaders });
      return true;
    }
    if (method === 'DELETE') {
      const cur = deps.db.db.prepare('SELECT id, agent_id, owner_user_id FROM webhooks WHERE id = ?').get(webhookId) as
        | { id: string; agent_id?: string | null; owner_user_id?: string | null }
        | undefined;
      if (!cur) throw notFound(`webhook not found: ${webhookId}`);
      assertAdminWebhookAccess(ctx, cur);
      deps.db.db.prepare('DELETE FROM webhooks WHERE id = ?').run(webhookId);
      sendJson(res, 200, { ok: true, id: webhookId });
      return true;
    }
  }

  if (sub === '/diagnostics' && method === 'GET') {
    const accounts = deps.modelOAuth?.listAccounts() ?? [];
    const oauthHealth = {
      total: accounts.length,
      connected: accounts.filter((a) => a.status === 'connected' || a.status === 'expiring').length,
      expired: accounts.filter((a) => a.status === 'expired').length,
      error: accounts.filter((a) => a.status === 'error').length,
    };
    sendJson(res, 200, {
      ok: true,
      hostVersion: HOST_VERSION,
      nodeVersion: process.version,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      users: deps.db.countUsers(),
      activeDevices: deps.db.countActiveDevices(),
      demoLlm: deps.router.isDemoForced() || !deps.router.hasRealConfiguredKey(),
      boxMode: deps.boxManager.getMode(),
      oauthHealth,
    });
    return true;
  }

  if (sub === '/tenant-settings' && (method === 'GET' || method === 'PUT')) {
    const buildTenantSettingsResponse = () => {
      const globalRaw = deps.db.getJsonScope<Record<string, unknown>>('global', {});
      const merged = deps.db.getHostSettings(auth.user.id) as unknown as Record<string, unknown>;
      const resolvedTz =
        (typeof globalRaw.userTimeZone === 'string' && globalRaw.userTimeZone.trim()) ||
        (typeof merged.userTimeZone === 'string' && merged.userTimeZone.trim()) ||
        'Asia/Shanghai';
      const globalNotifs =
        globalRaw.notifications && typeof globalRaw.notifications === 'object'
          ? (globalRaw.notifications as Record<string, unknown>)
          : merged.notifications && typeof merged.notifications === 'object'
            ? (merged.notifications as Record<string, unknown>)
            : { isEnabled: true };
      const sugRaw = deps.db.getJsonScope<Record<string, unknown>>('suggestions', {
        enabled: true,
        aiEnabled: true,
      });
      return {
        ...merged,
        userTimeZone: resolvedTz,
        timeZone: resolvedTz,
        notifications: globalNotifs,
        suggestions: {
          enabled: sugRaw.enabled !== false,
          aiEnabled: sugRaw.aiEnabled !== false,
          completionEnabled: sugRaw.completionEnabled !== false,
          learningEnabled: sugRaw.learningEnabled !== false,
          localCompletionEnabled: sugRaw.localCompletionEnabled !== false,
          displayStyle:
            sugRaw.displayStyleExplicit === true && sugRaw.displayStyle === 'popover'
              ? 'popover'
              : 'strip',
          aiPrompt: typeof sugRaw.aiPrompt === 'string' ? sugRaw.aiPrompt : '',
          completionPrompt: typeof sugRaw.completionPrompt === 'string' ? sugRaw.completionPrompt : '',
          quickPhrases: Array.isArray(sugRaw.quickPhrases)
            ? (sugRaw.quickPhrases as Array<{ id?: unknown; text?: unknown }>)
                .filter((p) => p && typeof p.id === 'string' && typeof p.text === 'string' && p.text.trim())
                .map((p) => ({ id: String(p.id), text: String(p.text).trim() }))
            : DEFAULT_SUGGESTIONS_SETTINGS.quickPhrases.map((p) => ({ ...p })),
        },
      };
    };

    if (method === 'GET') {
      sendJson(res, 200, buildTenantSettingsResponse());
      return true;
    }

    const patch = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const changedFields: string[] = [];
    const globalRaw = deps.db.getJsonScope<Record<string, unknown>>('global', {});
    let globalChanged = false;

    const tzInput =
      (typeof patch.userTimeZone === 'string' && patch.userTimeZone.trim()) ||
      (typeof patch.timeZone === 'string' && patch.timeZone.trim()) ||
      '';
    if (tzInput) {
      globalRaw.userTimeZone = tzInput;
      delete globalRaw.timeZone;
      globalChanged = true;
      changedFields.push('userTimeZone');
      // Keep admin's own non-overridden user scope in sync so getHostSettings(admin) reflects the new tenant default.
      const adminUserRaw = deps.db.getJsonScope<Record<string, unknown>>(`user:${auth.user.id}`, {});
      if (adminUserRaw.userTimeZone !== undefined && adminUserRaw.userTimeZoneOverride !== true) {
        delete adminUserRaw.userTimeZone;
        deps.db.setJsonScope(`user:${auth.user.id}`, adminUserRaw);
      }
    }

    if (patch.notifications && typeof patch.notifications === 'object' && !Array.isArray(patch.notifications)) {
      const prevNotif =
        globalRaw.notifications && typeof globalRaw.notifications === 'object'
          ? (globalRaw.notifications as Record<string, unknown>)
          : {};
      globalRaw.notifications = {
        ...prevNotif,
        ...(patch.notifications as Record<string, unknown>),
      };
      globalChanged = true;
      changedFields.push('notifications');
    }

    if (patch.suggestions && typeof patch.suggestions === 'object' && !Array.isArray(patch.suggestions)) {
      const prevSug = deps.db.getJsonScope<Record<string, unknown>>('suggestions', {
        enabled: true,
        aiEnabled: true,
        completionEnabled: true,
        learningEnabled: true,
        localCompletionEnabled: true,
      });
      const sugPatch = patch.suggestions as Record<string, unknown>;
      const nextSug: Record<string, unknown> = {
        ...prevSug,
        ...sugPatch,
      };
      if (sugPatch.aiPrompt !== undefined) {
        nextSug.aiPrompt = validateSuggestionPromptInput(sugPatch.aiPrompt, 'suggestions.aiPrompt') ?? '';
      }
      if (sugPatch.completionPrompt !== undefined) {
        nextSug.completionPrompt =
          validateSuggestionPromptInput(sugPatch.completionPrompt, 'suggestions.completionPrompt') ?? '';
      }
      if (sugPatch.quickPhrases !== undefined) {
        nextSug.quickPhrases = normalizeQuickPhrasesList(sugPatch.quickPhrases);
      }
      if (sugPatch.displayStyle !== undefined) {
        if (sugPatch.displayStyle !== 'popover' && sugPatch.displayStyle !== 'strip') {
          throw badRequest("suggestions.displayStyle must be 'popover' or 'strip'");
        }
        nextSug.displayStyle = sugPatch.displayStyle;
        nextSug.displayStyleExplicit = true;
      } else if (prevSug.displayStyleExplicit !== true && nextSug.displayStyle === 'popover') {
        delete nextSug.displayStyle;
      }
      nextSug.updatedAt = new Date().toISOString();
      deps.db.setJsonScope('suggestions', nextSug);
      delete globalRaw.suggestions;
      globalChanged = true;
      changedFields.push('suggestions');
    }

    if (globalChanged) {
      deps.db.setJsonScope('global', globalRaw);
    }

    const restPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (
        k === 'timeZone' ||
        k === 'userTimeZone' ||
        k === 'notifications' ||
        k === 'suggestions' ||
        k === 'executionMode' ||
        k === 'dualBrainFrontdesk'
      ) {
        continue;
      }
      restPatch[k] = v;
    }
    if (Object.keys(restPatch).length > 0) {
      const { fields } = deps.db.setHostSettings(auth.user.id, 'admin', restPatch);
      changedFields.push(...fields);
    }

    deps.bus.publish('host-settings', { fields: [...new Set(changedFields)] });
    deps.hotReloadConfig?.('api');
    sendJson(res, 200, buildTenantSettingsResponse());
    return true;
  }

  if (sub === '/agents' && method === 'GET') {
    const recs = deps.db.listOwnedAgentRecords(auth.user.id);
    sendJson(res, 200, { ok: true, agents: await deps.db.toAgentSummariesAsync(recs, true) });
    return true;
  }

  const adminVncTicketMatch = /^\/agents\/([^/]+)\/vnc-ticket$/.exec(sub);
  if (adminVncTicketMatch && method === 'POST') {
    const agentId = decodeURIComponent(adminVncTicketMatch[1]!);
    const ag = deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const slot: 'desktop' | 'fork' = body.slot === 'fork' ? 'fork' : 'desktop';
    const boxRow = deps.db.db.prepare('SELECT vnc_token FROM boxes WHERE agent_id = ?').get(agentId) as
      | { vnc_token?: string | null }
      | undefined;
    const vncToken = boxRow?.vnc_token ? String(boxRow.vnc_token) : '1';
    const resolved = deps.boxManager.resolveBoxForAgent(agentId, ag.ownerUserId);
    const ticket = deps.boxManager.issueVncTicket(agentId, slot, vncToken, {
      userId: auth.user.id,
      ...(resolved.boxId ? { boxId: resolved.boxId } : {}),
    });
    const wsPath =
      slot === 'fork' && vncToken
        ? `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}&token=${encodeURIComponent(vncToken)}`
        : `vnc/${slot}/websockify?ticket=${encodeURIComponent(ticket)}`;
    const vncUrl = `/vnc/${slot}/vnc.html?path=${encodeURIComponent(wsPath)}&autoconnect=true&resize=scale`;
    sendJson(res, 200, {
      ok: true,
      agentId,
      slot,
      ticket,
      vncUrl,
      viewerUrl: vncUrl,
      url: vncUrl,
    });
    return true;
  }

  if (sub === '/vnc/viewer' && method === 'GET') {
    sendJson(res, 200, { ok: true, viewers: deps.boxManager.listVncViewers() });
    return true;
  }

  if (sub === '/security/audit' && method === 'GET') {
    const limitRaw = Number(url.searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, limitRaw)) : 100;
    sendJson(res, 200, { ok: true, entries: deps.db.listSecurityAuditLogs(limit) });
    return true;
  }

  if (sub === '/invites' && method === 'GET') {
    const invites = deps.db.db.transaction(() => {
      const rawInvites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
      const pruned = pruneInviteTokens(rawInvites, Date.now());
      if (pruned.length !== rawInvites.length) {
        deps.db.setJsonScope('invite_tokens', pruned);
      }
      return pruned;
    })();
    sendJson(res, 200, { ok: true, invites });
    return true;
  }

  if (sub === '/invites' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const now = Date.now();
    const id = `inv-${uuid().slice(0, 10)}`;
    const token = newToken();
    const ttlHours = typeof body.ttlHours === 'number' && body.ttlHours > 0 ? Math.min(720, body.ttlHours) : 72;
    const item = {
      id,
      token,
      label: typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Account Invite',
      role: body.role === 'admin' ? 'admin' : 'member',
      maxUses: typeof body.maxUses === 'number' && body.maxUses > 0 ? Math.floor(body.maxUses) : 1,
      uses: 0,
      createdByUserId: auth.user.id,
      createdAtMs: now,
      expiresAtMs: now + ttlHours * 3600_000,
      revokedAtMs: null,
    };
    deps.db.db.transaction(() => {
      const invites = pruneInviteTokens(
        deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []),
        now,
      );
      invites.unshift(item);
      deps.db.setJsonScope('invite_tokens', invites.slice(0, MAX_INVITE_TOKENS));
      deps.db.recordSecurityAudit({
        eventType: 'admin_invite_created',
        actorUserId: auth.user.id,
        targetId: id,
        outcome: 'allowed',
        detail: { role: item.role, maxUses: item.maxUses },
      });
    })();
    const publicBase = (deps.origin ?? `${url.protocol}//${url.host}`).replace(/\/+$/, '');
    sendJson(res, 201, { ok: true, invite: item, inviteUrl: `${publicBase}/invite/${token}` });
    return true;
  }

  const inviteDelMatch = /^\/invites\/([^/]+)$/.exec(sub);
  if (inviteDelMatch && method === 'DELETE') {
    const targetId = decodeURIComponent(inviteDelMatch[1]!);
    const now = Date.now();
    deps.db.db.transaction(() => {
      const rawInvites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
      // Keep the newly revoked targetId with revokedAtMs so public invite links report 410 revoked,
      // while pruning other already-expired/revoked entries.
      const next = pruneInviteTokens(rawInvites, now, targetId).map((i) =>
        i.id === targetId ? { ...i, revokedAtMs: now } : i,
      );
      deps.db.setJsonScope('invite_tokens', next);
    })();
    sendJson(res, 200, { ok: true, id: targetId });
    return true;
  }

  if (sub === '/network' && method === 'GET') {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    sendJson(res, 200, { ok: true, ...deps.tailcat.getConfig() });
    return true;
  }

  if (sub === '/network' && (method === 'PUT' || method === 'POST')) {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const cfg = await deps.tailcat.saveConfig(body ?? {});
    deps.db.recordSecurityAudit({
      eventType: 'tailcat_network_update',
      actorUserId: auth.user.id,
      targetId: 'tailcat',
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: { enabled: cfg.enabled, external: cfg.external, relay: cfg.relay || null, rotate: body.rotate === true },
    });
    sendJson(res, 200, { ok: true, ...cfg });
    return true;
  }

  if (sub === '/network/link' && method === 'POST') {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    sendJson(res, 200, deps.tailcat.getLink());
    return true;
  }

  if (sub === '/network/test' && method === 'POST') {
    if (!deps.tailcat) throw new HttpError(503, 'tailcat service unavailable');
    const result = await deps.tailcat.testConnection();
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/updates/config' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    sendJson(res, 200, {
      ok: true,
      canEdit: true,
      config: deps.updates.getConfig(),
      status: deps.updates.getStatus(),
    });
    return true;
  }

  if (sub === '/updates/config' && (method === 'PUT' || method === 'POST')) {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const config = deps.updates.updateConfig(body ?? {});
    sendJson(res, 200, {
      ok: true,
      canEdit: true,
      config,
      status: deps.updates.getStatus(),
    });
    return true;
  }

  if (sub === '/updates/sync' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.updates.syncNow({
      notify: body.notify === true,
      platforms: Array.isArray(body.platforms)
        ? body.platforms.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
        : undefined,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (sub === '/updates/notify' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const platform = typeof body.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'all';
    const rawAccept = req.headers['accept-language'];
    const fallbackLocale =
      typeof body.locale === 'string' && body.locale.trim()
        ? body.locale.trim()
        : parseAcceptLanguageHeader(Array.isArray(rawAccept) ? rawAccept.join(',') : rawAccept);
    const result = await deps.updates.broadcastUpdateNotification(platform, undefined, {
      force: body.force !== false,
      fallbackLocale,
    });
    sendJson(res, 200, { ok: true, ...result, status: deps.updates.getStatus() });
    return true;
  }

  if (sub === '/updates/overview' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    if (refresh) {
      await deps.updates.syncNow({ notify: false }).catch(() => null);
      if (deps.boxUpdater) {
        await deps.boxUpdater.checkForUpdates({ refresh: true }).catch(() => null);
      }
    }
    const overview = deps.updates.getAdminOverview({
      hostVersion: HOST_VERSION,
      computers: deps.cuaRelay.listComputers(auth.user.id, 'admin'),
    });
    const box = deps.boxUpdater ? await deps.boxUpdater.getStatus({ refresh: false }).catch(() => null) : null;
    sendJson(res, 200, {
      ok: true,
      bootId: deps.bootId ?? HOST_BOOT_ID,
      ...overview,
      box,
    });
    return true;
  }

  if (sub === '/host/restart' && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required to restart Host');
    const requestRestart = deps.requestHostRestart;
    if (!requestRestart || deps.canRestartHost?.() === false) {
      throw new HttpError(503, 'host restart is not available in this runtime');
    }
    deps.db.recordSecurityAudit({
      eventType: 'host_restart_requested',
      actorUserId: auth.user.id,
      targetId: 'host',
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
    });
    // Send the response first; schedule the restart only once it has been written
    // so the audit row and the HTTP 200 are not racing with server shutdown.
    res.once('finish', () => {
      setTimeout(() => {
        try {
          requestRestart();
        } catch (err) {
          console.error('[rokbot-host] restart request failed:', err);
        }
      }, 0);
    });
    sendJson(res, 200, { ok: true, restarting: true, bootId: deps.bootId ?? HOST_BOOT_ID });
    return true;
  }

  if (sub === '/updates/apply-host' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.updates.applyHostUpdate({
      refresh: body.refresh !== false,
      track: typeof body.track === 'string' ? body.track : undefined,
      skipNpmInstall: body.skipNpmInstall === true,
    });
    deps.db.recordSecurityAudit({
      eventType: 'host_self_update',
      actorUserId: auth.user.id,
      targetId: result.version,
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: {
        previousVersion: result.previousVersion,
        version: result.version,
        webUpdated: result.webUpdated,
        restarting: result.restarting,
      },
    });
    sendJson(res, 200, { ...result, bootId: deps.bootId ?? HOST_BOOT_ID });
    return true;
  }

  if (sub === '/updates/apply-web' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.updates.applyWebUpdate({
      refresh: body.refresh !== false,
      track: typeof body.track === 'string' ? body.track : undefined,
    });
    deps.db.recordSecurityAudit({
      eventType: 'web_self_update',
      actorUserId: auth.user.id,
      targetId: result.version,
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: { previousVersion: result.previousVersion, version: result.version },
    });
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/updates/box/status' && method === 'GET') {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const box = await deps.boxUpdater.getStatus({ refresh });
    sendJson(res, 200, { ok: true, box, config: deps.boxUpdater.getConfig() });
    return true;
  }

  if (sub === '/updates/box/config' && (method === 'PUT' || method === 'POST')) {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const config = deps.boxUpdater.updateConfig({
      upstreamImage: typeof body.upstreamImage === 'string' ? body.upstreamImage : undefined,
      containerName: typeof body.containerName === 'string' ? body.containerName : undefined,
      autoCheck: typeof body.autoCheck === 'boolean' ? body.autoCheck : undefined,
    });
    const box = await deps.boxUpdater.checkForUpdates({ refresh: true });
    sendJson(res, 200, { ok: true, config, box });
    return true;
  }

  if (sub === '/updates/box/check' && method === 'POST') {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const box = await deps.boxUpdater.checkForUpdates({
      refresh: true,
      image: typeof body.image === 'string' && body.image.trim() ? body.image.trim() : undefined,
    });
    sendJson(res, 200, { ok: true, box, config: deps.boxUpdater.getConfig() });
    return true;
  }

  if (sub === '/updates/apply-box' && method === 'POST') {
    if (!deps.boxUpdater) throw new HttpError(503, 'box updater unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = await deps.boxUpdater.applyBoxUpdate({
      image: typeof body.image === 'string' && body.image.trim() ? body.image.trim() : undefined,
      force: body.force === true,
      pull: body.pull !== false,
    });
    deps.db.recordSecurityAudit({
      eventType: 'box_image_update',
      actorUserId: auth.user.id,
      targetId: result.containerName,
      remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
      outcome: 'allowed',
      detail: {
        targetImage: result.targetImage,
        previousImageId: result.previousImageId,
        newImageId: result.newImageId,
        newDigest: result.newDigest,
        pulled: result.pulled,
      },
    });
    sendJson(res, 200, result);
    return true;
  }


  return false;
}
