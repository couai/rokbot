import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from '../../../auth/passwords.js';
import { ADMIN_COOKIE_NAME } from '../../../auth/service.js';
import { UserRole } from '../../../storage/db.js';
import { buildUsageOverview, buildUsageReport } from '../../../storage/usage.js';
import { badRequest, cookie, forbidden, HttpError, notFound, parseCookies, readJson, sendJson } from '../../../util/http.js';
import { MEDIA_SECTION_KEYS } from '../../admin-media-config.js';
import { HOST_BOOT_ID, HOST_VERSION } from '../../rpc.js';
import type { AdminRouteContext } from './context.js';

export async function handleAdminUsersDevicesRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  if (sub === '/pairing-keys' || /^\/pairing-keys\/[^/]+$/.test(sub)) {
    throw new HttpError(410, 'pairing-code authentication has been removed; sign in with username and password');
  }

  if (sub === '/users' && method === 'GET') {
    const userBoxes = deps.boxManager.listUserBoxes();
    const users = deps.db.listUsers().map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.displayName,
      role: u.role,
      createdAtMs: u.createdAtMs,
      boxConfig: userBoxes[u.id] ?? null,
      resolvedBox: deps.boxManager.resolveBoxForUser(u.id),
    }));
    sendJson(res, 200, { ok: true, users });
    return true;
  }

  if (sub === '/users' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const user = deps.auth.createUser({
      username: String(body.username ?? ''),
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      password: String(body.password ?? ''),
      role: body.role === 'admin' ? 'admin' : 'member',
    });
    if (body.box && typeof body.box === 'object' && !Array.isArray(body.box)) {
      deps.boxManager.updateUserBoxConfig(user.id, body.box as Record<string, unknown>);
    }
    sendJson(res, 201, {
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        boxConfig: deps.boxManager.getUserBoxConfig(user.id),
        resolvedBox: deps.boxManager.resolveBoxForUser(user.id),
      },
    });
    return true;
  }

  const userBoxMatch = /^\/users\/([^/]+)\/box$/.exec(sub);
  if (userBoxMatch) {
    const targetId = decodeURIComponent(userBoxMatch[1]!);
    const existing = deps.db.getUserById(targetId);
    if (!existing) throw notFound(`user not found: ${targetId}`);
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        userId: targetId,
        config: deps.boxManager.getUserBoxConfig(targetId),
        resolved: deps.boxManager.resolveBoxForUser(targetId),
      });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (body.executionBoxId === 'host' && existing.role !== 'admin') {
        throw forbidden('host execution mode is restricted to administrators');
      }
      const config = deps.boxManager.updateUserBoxConfig(targetId, body);
      deps.bus.publish('forever-box', { userId: targetId, updatedAtMs: Date.now() });
      deps.db.recordSecurityAudit({
        eventType: 'admin_user_box_updated',
        actorUserId: auth.user.id,
        targetId,
        outcome: 'allowed',
        detail: {
          executionBoxId: config.executionBoxId ?? null,
          preset: config.preset,
          enabled: config.enabled,
        },
      });
      sendJson(res, 200, {
        ok: true,
        userId: targetId,
        config,
        resolved: deps.boxManager.resolveBoxForUser(targetId),
      });
      return true;
    }
    if (method === 'DELETE') {
      deps.boxManager.clearUserBoxConfig(targetId);
      deps.bus.publish('forever-box', { userId: targetId, updatedAtMs: Date.now() });
      sendJson(res, 200, {
        ok: true,
        userId: targetId,
        config: null,
        resolved: deps.boxManager.resolveBoxForUser(targetId),
      });
      return true;
    }
  }

  const userPwMatch = /^\/users\/([^/]+)\/password$/.exec(sub);
  if (userPwMatch && method === 'POST') {
    const targetId = decodeURIComponent(userPwMatch[1]!);
    const existing = deps.db.getUserById(targetId);
    if (!existing) throw notFound(`user not found: ${targetId}`);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8 || password.length > 128) {
      throw badRequest('password must be 8..128 characters');
    }
    deps.db.updateUserPassword(targetId, hashPassword(password));
    deps.db.recordSecurityAudit({
      eventType: 'admin_user_password_reset',
      actorUserId: auth.user.id,
      targetId,
      outcome: 'allowed',
      detail: { revokeDevices: body.revokeDevices === true },
    });
    let revokedDevices = 0;
    if (body.revokeDevices === true) {
      for (const dev of deps.db.listDevices()) {
        if (dev.userId === targetId && !dev.revokedAtMs) {
          deps.db.revokeDevice(dev.id);
          deps.boxManager.revokeTicketsForDevice(dev.id);
          revokedDevices += 1;
        }
      }
      deps.boxManager.revokeTicketsForUser(targetId);
    }
    sendJson(res, 200, { ok: true, id: targetId, revokedDevices });
    return true;
  }

  const userQuotaMatch = /^\/users\/([^/]+)\/quota$/.exec(sub);
  if (userQuotaMatch) {
    const targetId = decodeURIComponent(userQuotaMatch[1]!);
    const existing = deps.db.getUserById(targetId);
    if (!existing) throw notFound(`user not found: ${targetId}`);
    if (method === 'GET') {
      const now = Date.now();
      const dayAgo = now - 86_400_000;
      const monthAgo = now - 30 * 86_400_000;
      sendJson(res, 200, {
        ok: true,
        quota: deps.db.getUserQuota(targetId),
        usage: {
          daily: deps.db.getUserSpendAndTokens(targetId, dayAgo),
          monthly: deps.db.getUserSpendAndTokens(targetId, monthAgo),
        },
      });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const optStrArr = (v: unknown) =>
        v === null ? null : Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : undefined;
      const optNum = (v: unknown) =>
        v === null || v === ''
          ? null
          : typeof v === 'number' && Number.isFinite(v) && v >= 0
            ? v
            : undefined;
      const quota = deps.db.setUserQuota(targetId, {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        allowedProfileIds: optStrArr(body.allowedProfileIds),
        allowedProviderIds: optStrArr(body.allowedProviderIds),
        dailySpendLimitUsd: optNum(body.dailySpendLimitUsd),
        monthlySpendLimitUsd: optNum(body.monthlySpendLimitUsd),
        dailyTokenLimit: optNum(body.dailyTokenLimit),
        concurrencyLimit: optNum(body.concurrencyLimit),
        mediaRpmLimit: optNum(body.mediaRpmLimit),
      });
      deps.db.recordSecurityAudit({
        eventType: 'admin_user_quota_updated',
        actorUserId: auth.user.id,
        targetId,
        outcome: 'allowed',
        detail: quota as unknown as Record<string, unknown>,
      });
      sendJson(res, 200, { ok: true, quota });
      return true;
    }
  }

  const userItemMatch = /^\/users\/([^/]+)$/.exec(sub);
  if (userItemMatch) {
    const targetId = decodeURIComponent(userItemMatch[1]!);
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const existing = deps.db.getUserById(targetId);
      if (!existing) throw notFound(`user not found: ${targetId}`);
      const nextRole: UserRole | undefined =
        body.role === 'admin' || body.role === 'member' ? body.role : undefined;
      if (existing.role === 'admin' && nextRole === 'member') {
        const admins = deps.db.listUsers().filter((u) => u.role === 'admin');
        if (admins.length <= 1) throw badRequest('cannot demote the last admin user');
      }
      if (typeof body.password === 'string' && body.password.length > 0) {
        if (body.password.length < 8 || body.password.length > 128) {
          throw badRequest('password must be 8..128 characters');
        }
        deps.db.updateUserPassword(targetId, hashPassword(body.password));
      }
      const updated = deps.db.updateUserAdmin(targetId, {
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        role: nextRole,
      })!;
      if (existing.role === 'admin' && nextRole === 'member') {
        deps.db.db.prepare('UPDATE devices SET admin_trusted = 0 WHERE user_id = ?').run(targetId);
        deps.db.deleteAdminSessionsForUser(targetId, null);
        deps.boxManager.revokeTicketsForUser(targetId);
        deps.bus.disconnectUser(targetId);
      }
      sendJson(res, 200, {
        ok: true,
        user: { id: updated.id, username: updated.username, displayName: updated.displayName, role: updated.role },
      });
      return true;
    }
    if (method === 'DELETE') {
      const existing = deps.db.getUserById(targetId);
      if (!existing) throw notFound(`user not found: ${targetId}`);
      if (existing.role === 'admin') {
        const admins = deps.db.listUsers().filter((u) => u.role === 'admin');
        if (admins.length <= 1) throw badRequest('cannot delete the last admin user');
      }
      // 1. Abort running turns for all owned agents & capture dirs
      const ownedAgents = deps.db.listOwnedAgentRecords(targetId);
      for (const ag of ownedAgents) {
        try {
          deps.kernel?.interruptAgentRun(ag.id, { discardSteers: true });
        } catch {
          // ignore
        }
      }
      // 2. Disconnect active SSE streams, revoke VNC tickets, and close AGY tunnels
      deps.bus.disconnectUser(targetId);
      deps.boxManager.revokeTicketsForUser(targetId);
      // 3. Delete owned connectors, vault secrets, memory, quotas, settings, and box overrides
      try {
        deps.db.db.prepare('DELETE FROM connector_accounts WHERE owner_user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM connectors WHERE owner_user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM auto_approve_rules WHERE owner_user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM user_memory WHERE user_id = ?').run(targetId);
        deps.db.deleteMemoryItemsForOwner('user', targetId);
        const ownedAgents = deps.db.listAgentRecordsForUser(targetId, 'member');
        for (const ag of ownedAgents) {
          if (ag.ownerUserId === targetId) deps.db.deleteMemoryItemsForOwner('agent', ag.id);
        }
        deps.db.db.prepare('DELETE FROM user_quotas WHERE user_id = ?').run(targetId);
        deps.db.db.prepare('DELETE FROM vault_secrets WHERE user_id = ?').run(targetId);
      } catch {
        // tolerate older schemas
      }
      try {
        deps.db.db
          .prepare('DELETE FROM host_settings WHERE scope IN (?, ?, ?) OR scope LIKE ?')
          .run(`user:${targetId}`, `migrate_tokens:${targetId}`, `migrate_packages:${targetId}`, `draft:${targetId}:%`);
      } catch {
        // ignore
      }
      try {
        deps.boxManager.clearUserBoxConfig(targetId);
      } catch {
        // ignore
      }
      deps.db.deleteUser(targetId);
      // The foreign-key cascade bypasses the normal deleteAgents RPC.
      for (const ag of ownedAgents) {
        if (deps.kernel) deps.kernel.resetAgentRuntime(ag.id, { deleted: true });
        else deps.boxManager.releaseHostClient(ag.id);
        const agDir = path.join(deps.db.agentsDir, ag.id);
        try {
          fs.rmSync(agDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      try {
        const memPath = deps.db.getUserMemoryPath(targetId);
        if (fs.existsSync(memPath)) fs.rmSync(memPath, { force: true });
      } catch {
        // ignore
      }
      sendJson(res, 200, { ok: true, id: targetId });
      return true;
    }
  }

  if (sub === '/devices' && method === 'GET') {
    const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const onlineIds = deps.bus.getOnlineDeviceIds();
    const userById = new Map(deps.db.listUsers().map((u) => [u.id, u]));
    const dupGroups = new Map<string, number>();
    let onlineCount = 0;
    let recentCount = 0;
    let idleCount = 0;
    let revokedCount = 0;

    const devices = deps.db.listDevices().map((d) => {
      const owner = userById.get(d.userId);
      const isRevoked = Boolean(d.revokedAtMs);
      const isOnline = !isRevoked && onlineIds.has(d.id);
      const sessionState: 'online' | 'recent' | 'idle' | 'revoked' = isRevoked
        ? 'revoked'
        : isOnline
          ? 'online'
          : now - d.lastSeenAtMs < RECENT_WINDOW_MS
            ? 'recent'
            : 'idle';
      if (sessionState === 'online') onlineCount += 1;
      else if (sessionState === 'recent') recentCount += 1;
      else if (sessionState === 'idle') idleCount += 1;
      else revokedCount += 1;

      if (!isRevoked) {
        const gKey = `${d.userId}|${d.platform}|${d.clientKind}|${d.deviceName.trim().toLowerCase()}`;
        dupGroups.set(gKey, (dupGroups.get(gKey) ?? 0) + 1);
      }

      return {
        id: d.id,
        userId: d.userId,
        username: owner?.username ?? null,
        displayName: owner?.displayName ?? null,
        ownerUsername: owner?.username ?? null,
        ownerDisplayName: owner?.displayName ?? null,
        deviceName: d.deviceName,
        platform: d.platform,
        clientKind: d.clientKind,
        clientDeviceId: d.clientDeviceId,
        createdAtMs: d.createdAtMs,
        revokedAtMs: d.revokedAtMs,
        lastSeenAtMs: d.lastSeenAtMs,
        online: isOnline,
        sessionState,
      };
    });

    devices.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const aRev = Boolean(a.revokedAtMs);
      const bRev = Boolean(b.revokedAtMs);
      if (aRev !== bRev) return aRev ? 1 : -1;
      return b.lastSeenAtMs - a.lastSeenAtMs;
    });

    let duplicateCount = 0;
    for (const c of dupGroups.values()) {
      if (c > 1) duplicateCount += c - 1;
    }

    sendJson(res, 200, {
      ok: true,
      devices,
      summary: {
        online: onlineCount,
        recent: recentCount,
        idle: idleCount,
        revoked: revokedCount,
        active: onlineCount + recentCount + idleCount,
        duplicates: duplicateCount,
        total: devices.length,
      },
    });
    return true;
  }

  if (sub === '/devices/deduplicate' && method === 'POST') {
    const onlineIds = deps.bus.getOnlineDeviceIds();
    const groups = new Map<string, ReturnType<typeof deps.db.listDevices>>();
    for (const d of deps.db.listDevices()) {
      if (d.revokedAtMs) continue;
      const gKey = `${d.userId}|${d.platform}|${d.clientKind}|${d.deviceName.trim().toLowerCase()}`;
      const list = groups.get(gKey) ?? [];
      list.push(d);
      groups.set(gKey, list);
    }
    let removed = 0;
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        const ao = onlineIds.has(a.id) ? 1 : 0;
        const bo = onlineIds.has(b.id) ? 1 : 0;
        if (ao !== bo) return bo - ao;
        if (b.lastSeenAtMs !== a.lastSeenAtMs) return b.lastSeenAtMs - a.lastSeenAtMs;
        return b.createdAtMs - a.createdAtMs;
      });
      // Keep the primary (most recent / online) plus any other currently online devices.
      for (let i = 1; i < list.length; i++) {
        const d = list[i]!;
        if (onlineIds.has(d.id)) continue;
        deps.db.revokeDevice(d.id);
        deps.boxManager.revokeTicketsForDevice(d.id);
        deps.db.deleteDevice(d.id);
        removed += 1;
      }
    }
    deps.db.recordSecurityAudit({
      eventType: 'admin_devices_deduplicated',
      actorUserId: auth.user.id,
      targetId: 'devices',
      outcome: 'allowed',
      detail: { removed },
    });
    sendJson(res, 200, { ok: true, removed, remaining: deps.db.listDevices().length });
    return true;
  }

  if (sub === '/devices/cleanup' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const mode =
      body.mode === 'revoked' || body.mode === 'offline' || body.mode === 'stale' ? body.mode : 'stale';
    const olderThanHoursRaw = Number(body.olderThanHours ?? 24);
    const olderThanHours = Number.isFinite(olderThanHoursRaw) && olderThanHoursRaw > 0 ? olderThanHoursRaw : 24;
    const includeRecent = body.includeRecent === true;
    const cutoffMs = Date.now() - (mode === 'offline' ? (includeRecent ? 0 : 5 * 60 * 1000) : olderThanHours * 3600_000);
    const onlineIds = deps.bus.getOnlineDeviceIds();
    let removed = 0;

    if (mode === 'revoked') {
      removed = deps.db.deleteRevokedDevices();
    } else {
      for (const d of deps.db.listDevices()) {
        if (d.revokedAtMs) {
          deps.boxManager.revokeTicketsForDevice(d.id);
          if (deps.db.deleteDevice(d.id)) removed += 1;
          continue;
        }
        if (onlineIds.has(d.id)) continue;
        if (d.lastSeenAtMs < cutoffMs) {
          deps.db.revokeDevice(d.id);
          deps.boxManager.revokeTicketsForDevice(d.id);
          if (deps.db.deleteDevice(d.id)) removed += 1;
        }
      }
    }
    deps.db.recordSecurityAudit({
      eventType: 'admin_devices_cleaned',
      actorUserId: auth.user.id,
      targetId: mode,
      outcome: 'allowed',
      detail: { mode, olderThanHours, removed },
    });
    sendJson(res, 200, { ok: true, mode, removed, remaining: deps.db.listDevices().length });
    return true;
  }

  if (sub === '/devices/revoke-batch' && method === 'POST') {
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x).trim()).filter(Boolean) : [];
    const remove = body.remove === true;
    let revoked = 0;
    for (const id of ids) {
      if (!deps.db.getDeviceById(id)) continue;
      deps.db.revokeDevice(id);
      deps.boxManager.revokeTicketsForDevice(id);
      if (remove) deps.db.deleteDevice(id);
      revoked += 1;
    }
    deps.db.recordSecurityAudit({
      eventType: 'admin_devices_revoked_batch',
      actorUserId: auth.user.id,
      targetId: 'devices',
      outcome: 'allowed',
      detail: { revoked, remove },
    });
    sendJson(res, 200, { ok: true, revoked, remaining: deps.db.listDevices().length });
    return true;
  }

  const devDelMatch = /^\/devices\/([^/]+)\/revoke$/.exec(sub);
  if (devDelMatch && method === 'POST') {
    const devId = decodeURIComponent(devDelMatch[1]!);
    deps.db.revokeDevice(devId);
    deps.boxManager.revokeTicketsForDevice(devId);
    deps.db.recordSecurityAudit({
      eventType: 'admin_device_revoked',
      actorUserId: auth.user.id,
      targetId: devId,
      outcome: 'allowed',
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  const devItemMatch = /^\/devices\/([^/]+)$/.exec(sub);
  if (devItemMatch && method === 'DELETE') {
    const devId = decodeURIComponent(devItemMatch[1]!);
    deps.boxManager.revokeTicketsForDevice(devId);
    const deleted = deps.db.deleteDevice(devId);
    if (!deleted) throw notFound(`device not found: ${devId}`);
    deps.db.recordSecurityAudit({
      eventType: 'admin_device_deleted',
      actorUserId: auth.user.id,
      targetId: devId,
      outcome: 'allowed',
    });
    sendJson(res, 200, { ok: true, id: devId });
    return true;
  }

  if (sub === '/overview' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    const agents = deps.db.listOwnedAgentRecords(auth.user.id).map((r) => deps.db.toAgentSummary(r, true));
    const usage = buildUsageOverview(
      deps.db,
      auth.user.id,
      'admin',
      tz,
      '7d',
      (model, providerId, profileId) => deps.router.getPricingForModel(model, { providerId, profileId }),
      'all',
    );
    const todayPeriod = usage.periods.find((p) => p.id === 'today');
    const d7Period = usage.periods.find((p) => p.id === '7d');
    const d30Period = usage.periods.find((p) => p.id === '30d');
    const computers = deps.cuaRelay.listComputers();
    const installedConns = deps.connectors.listInstalled();
    const boxCfg = deps.boxManager.getPublicConfig();
    const defaultBox = deps.boxManager.getDefaultRegisteredBox();
    const boxReady =
      boxCfg.mode === 'none'
        ? false
        : boxCfg.mode === 'host'
          ? true
          : Boolean(defaultBox?.enabled || (boxCfg.remoteExecUrl && boxCfg.hasRemoteToken));
    const updatesCfg = deps.updates?.getConfig();
    const updatesStatus = deps.updates?.getStatus();
    let updatesLatest: string | null = null;
    if (updatesStatus) {
      for (const k of ['web', 'mac', 'win', 'linux', 'android', 'ios'] as const) {
        const p = updatesStatus.platforms?.[k];
        if (p?.versionName) {
          updatesLatest = `${k}: ${p.versionName}`;
          break;
        }
      }
    }
    const invites = deps.db.getJsonScope<Record<string, unknown>[]>('invite_tokens', []);
    const nowMs = Date.now();
    const invitesActiveCount = invites.filter((inv) => {
      if (inv.revokedAtMs) return false;
      const exp = Number(inv.expiresAtMs ?? 0);
      if (exp > 0 && exp <= nowMs) return false;
      const maxUses = Number(inv.maxUses ?? 1);
      const uses = Number(inv.uses ?? 0);
      return uses < maxUses;
    }).length;
    const securityAuditCount = (
      deps.db.db.prepare('SELECT COUNT(*) AS c FROM security_audit_logs').get() as { c: number } | undefined
    )?.c ?? 0;
    const skillsCount = (deps.db.db.prepare('SELECT COUNT(*) AS c FROM skills').get() as { c: number } | undefined)?.c ?? 0;
    const automationsCount = deps.scheduler.listAll(auth.user.id).length;
    const hostSettings = deps.db.getHostSettings(auth.user.id);
    const webhooksCount = (
      deps.db.db.prepare('SELECT COUNT(*) AS c FROM webhooks').get() as { c: number } | undefined
    )?.c ?? 0;
    const rawMedia = deps.db.getJsonScope<Record<string, unknown>>('media_config', {});
    const mediaConfigured = MEDIA_SECTION_KEYS.some((k) => {
      const sec = rawMedia[k];
      if (!sec || typeof sec !== 'object') return false;
      const o = sec as Record<string, unknown>;
      return Boolean(
        (typeof o.apiKey === 'string' && o.apiKey.trim()) ||
          (typeof o.endpoint === 'string' && o.endpoint.trim()) ||
          (typeof o.baseUrl === 'string' && o.baseUrl.trim()) ||
          (typeof o.url === 'string' && o.url.trim()),
      );
    });
    const webClientAvailable = Boolean(deps.webDistDir && fs.existsSync(path.join(deps.webDistDir, 'index.html')));
    const publicUrl = deps.origin ?? `${url.protocol}//${url.host}`;
    const ovOnlineIds = deps.bus.getOnlineDeviceIds();
    const ovActiveDevices = deps.db.listDevices().filter((d) => !d.revokedAtMs);
    const ovOnlineCount = ovActiveDevices.filter((d) => ovOnlineIds.has(d.id)).length;
    const ovRecentCount = ovActiveDevices.filter(
      (d) => ovOnlineIds.has(d.id) || nowMs - d.lastSeenAtMs < 24 * 60 * 60 * 1000,
    ).length;
    sendJson(res, 200, {
      ok: true,
      initialized: deps.auth.isInitialized(),
      hostVersion: HOST_VERSION,
      bootId: deps.bootId ?? HOST_BOOT_ID,
      demoLlm: deps.router.isDemoForced() || !deps.router.hasRealConfiguredKey(),
      activeBotsCount: agents.filter((a) => a.isRunning).length,
      totalBotsCount: agents.length,
      agents,
      bots: agents,
      tokenUsage: {
        today: todayPeriod,
        d7: d7Period,
        d30: d30Period,
        hourlyBuckets: todayPeriod?.buckets ?? [],
        dailyBuckets: d30Period?.buckets ?? [],
        byModel: d30Period?.models ?? [],
      },
      computers,
      connectedDesktopsCount: computers.filter((c) => c.connected).length,
      connectorsSummary: {
        total: installedConns.length,
        connected: installedConns.filter((c) => c.status === 'connected').length,
        cuaEnabled: deps.cuaRelay.isComputerControlEnabled(),
      },
      devicesCount: deps.db.countActiveDevices(),
      onlineDevicesCount: ovOnlineCount,
      recentDevicesCount: ovRecentCount,
      usersCount: deps.db.countUsers(),
      moduleSummaries: {
        boxMode: boxCfg.mode,
        defaultBox: defaultBox
          ? { id: defaultBox.id, name: defaultBox.name, kind: defaultBox.kind, status: defaultBox.status, builtin: defaultBox.builtin }
          : null,
        boxReady,
        updatesEnabled: Boolean(updatesCfg?.enabled),
        updatesLatest,
        invitesActiveCount,
        securityAuditCount,
        skillsCount,
        automationsCount,
        autoApproveEnabled: Boolean(hostSettings.autoReviewInstructions?.isEnabled),
        webhooksCount,
        mediaConfigured,
        webClientAvailable,
        publicUrl,
      },
    });
    return true;
  }

  if (sub === '/profile' && method === 'PATCH') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const cookies = parseCookies(req.headers.cookie);
    const currentSessionId = cookies[ADMIN_COOKIE_NAME];
    const changingPassword = typeof body.newPassword === 'string' && body.newPassword.length > 0;
    const updated = deps.auth.updateAdminProfile(
      auth.user.id,
      {
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        currentPassword: typeof body.currentPassword === 'string' ? body.currentPassword : undefined,
        newPassword: typeof body.newPassword === 'string' ? body.newPassword : undefined,
      },
      { currentSessionId },
    );
    if (changingPassword) {
      deps.db.recordSecurityAudit({
        eventType: 'admin_password_changed',
        actorUserId: auth.user.id,
        targetId: auth.user.id,
        remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
        outcome: 'allowed',
        detail: { username: updated.username },
      });
    }
    sendJson(res, 200, {
      ok: true,
      user: { id: updated.id, username: updated.username, displayName: updated.displayName, role: updated.role },
    });
    return true;
  }

  if (sub === '/usage/report' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    const range = url.searchParams.get('range') || '7d';
    const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
    const limitRaw = Number(url.searchParams.get('limit') ?? '50');
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 50;
    const filters: Record<string, string> = {};
    const agentParam = url.searchParams.get('agentId') ?? url.searchParams.get('agent');
    const modelParam = url.searchParams.get('model');
    const providerParam = url.searchParams.get('providerId') ?? url.searchParams.get('provider');
    const kindParam = url.searchParams.get('kind');
    const roleParam = url.searchParams.get('role');
    const subagentIdParam = url.searchParams.get('subagentId');
    const userParam = url.searchParams.get('userId') ?? url.searchParams.get('user');
    const statusParam = url.searchParams.get('status');
    if (agentParam) filters.agent = agentParam;
    if (modelParam) filters.model = modelParam;
    if (providerParam) filters.provider = providerParam;
    if (kindParam) filters.kind = kindParam;
    if (roleParam) filters.role = roleParam;
    if (subagentIdParam) filters.subagentId = subagentIdParam;
    if (userParam) filters.user = userParam;
    if (statusParam) filters.status = statusParam;

    const report = buildUsageReport(deps.db, auth.user.id, 'admin', {
      timeZone: tz,
      range,
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      scope: 'all',
      filters,
      offset,
      limit,
      resolvePrice: (model, providerId, profileId) => deps.router.getPricingForModel(model, { providerId, profileId }),
    });
    sendJson(res, 200, {
      ...report,
      filterOptions: {
        bots: report.options.agent,
        models: report.options.model,
        providers: report.options.provider,
        kinds: report.options.kind,
        roles: report.options.role,
        users: report.options.user,
      },
    });
    return true;
  }


  return false;
}
