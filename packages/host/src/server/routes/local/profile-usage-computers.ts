import os from 'node:os';
import { hashPasswordAsync, verifyPasswordAsync } from '../../../auth/passwords.js';
import { ADMIN_COOKIE_NAME } from '../../../auth/service.js';
import { HOST_LOCAL_COMPUTER_ID } from '../../../box/host-cua-driver.js';
import { detectHostGuiCapabilities } from '../../../box/host-os-drivers.js';
import { CUA_DRIVER_TOOLS } from '../../../connectors/catalog.js';
import { CuaRelay } from '../../../kernel/cua-relay.js';
import { getMcpServerForBus, getMcpServerForDb } from '../../../mcp/server.js';
import { resolveLocalToolPermission } from '../../../storage/db.js';
import { buildUsageOverview, buildUsageReport } from '../../../storage/usage.js';
import { queryTurnDiagnostics } from '../../../kernel/diagnostics/turn-telemetry.js';
import {
  buildProductionBenchTrends,
  compareProductionBenchRuns,
  listProductionBenchRuns,
} from '../../../kernel/diagnostics/production-bench.js';
import { listDiagnosticAlerts } from '../../../kernel/diagnostics/alerts.js';
import { getPluginAndConnectorHealth } from '../../../kernel/diagnostics/health-errors.js';
import { listDiagnosticReports } from '../../../kernel/diagnostics/reports.js';
import { badRequest, forbidden, HttpError, notFound, parseCookies, readJson, sendJson } from '../../../util/http.js';
import { sha256Hex } from '../../../util/ids.js';
import {
  getPasswordFailureRecord,
  passwordFailureTracker,
  recordPasswordFailure,
  buildUserProfilePayload,
  validateTimeZone,
  type LocalRouteContext,
} from './helpers.js';

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export async function handleLocalProfileUsageComputersRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps } = ctx;

  /* ------------------------- 44-47. Profile, Avatar, Password & Self-Devices ------------------------- */
  if (pathname === '/local/profile' && method === 'GET') {
    sendJson(res, 200, buildUserProfilePayload(auth.user));
    return true;
  }

  if (pathname === '/local/profile' && method === 'PUT') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const patch: { displayName?: string; avatarDataUrl?: string | null } = {};
    if ('displayName' in body && body.displayName !== undefined) {
      if (typeof body.displayName !== 'string') throw badRequest('displayName must be a string');
      const trimmed = body.displayName.trim();
      if (trimmed.length < 1 || trimmed.length > 80) throw badRequest('displayName must be 1..80 characters');
      patch.displayName = trimmed;
    }
    if ('avatarDataUrl' in body && body.avatarDataUrl !== undefined) {
      if (body.avatarDataUrl === null) {
        patch.avatarDataUrl = null;
      } else if (typeof body.avatarDataUrl === 'string') {
        const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(body.avatarDataUrl.trim());
        if (!m) throw badRequest('avatarDataUrl must be data-url(png|jpeg|webp) or null');
        const decodedBytes = Buffer.from(m[2]!, 'base64');
        if (decodedBytes.length > 3 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 3 MiB');
        patch.avatarDataUrl = body.avatarDataUrl.trim();
      } else {
        throw badRequest('avatarDataUrl must be data-url(png|jpeg|webp) or null');
      }
    }
    const updated = deps.db.updateUserProfile(auth.user.id, patch)!;
    const profile = buildUserProfilePayload(updated);
    deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
    sendJson(res, 200, profile);
    return true;
  }

  if (pathname === '/local/profile/avatar' && method === 'POST') {
    const body = (await readJson(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    let dataUrl = '';
    if (typeof body.avatarDataUrl === 'string' && body.avatarDataUrl.trim()) {
      dataUrl = body.avatarDataUrl.trim();
    } else if (typeof body.bytesBase64 === 'string' && body.bytesBase64.trim()) {
      const mime =
        typeof body.mimeType === 'string' && /^image\/(png|jpeg|webp)$/i.test(body.mimeType.trim())
          ? body.mimeType.trim().toLowerCase()
          : 'image/png';
      dataUrl = `data:${mime};base64,${body.bytesBase64.trim().replace(/^data:image\/[^;]+;base64,/i, '')}`;
    } else {
      throw badRequest('avatarDataUrl or bytesBase64 is required');
    }
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw badRequest('avatar must be png, jpeg, or webp');
    const decoded = Buffer.from(m[2]!, 'base64');
    if (decoded.length > 3 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 3 MiB');
    const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: dataUrl })!;
    const profile = buildUserProfilePayload(updated);
    deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
    sendJson(res, 200, { ok: true, profile });
    return true;
  }

  if (pathname === '/local/profile/avatar' && method === 'DELETE') {
    const updated = deps.db.updateUserProfile(auth.user.id, { avatarDataUrl: null })!;
    const profile = buildUserProfilePayload(updated);
    deps.bus.publish('profile', profile, { ownerUserId: auth.user.id });
    sendJson(res, 200, { ok: true, profile });
    return true;
  }

  if (pathname === '/local/profile/avatar' && method === 'GET') {
    if (!auth.user.avatarDataUrl) {
      throw notFound('user avatar not set');
    }
    const m = /^data:([^;]+);base64,(.+)$/.exec(auth.user.avatarDataUrl);
    if (!m) {
      throw notFound('user avatar not set');
    }
    const etag = `"uav-${auth.user.updatedAtMs}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': 'private, max-age=3600',
      });
      res.end();
      return true;
    }
    const buf = Buffer.from(m[2]!, 'base64');
    res.writeHead(200, {
      'Content-Type': m[1]!,
      'Content-Length': buf.length,
      ETag: etag,
      'Cache-Control': 'private, max-age=3600',
    });
    res.end(buf);
    return true;
  }

  if (pathname === '/local/account/password' && method === 'POST') {
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    const rlKey = `${remoteIp}:${auth.user.id}`;
    const now = Date.now();
    const rlRec = getPasswordFailureRecord(rlKey, now);
    if (rlRec && rlRec.count >= 10) {
      throw new HttpError(429, 'too many failed password attempts, try again later');
    }

    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const currentPassword = String(body.currentPassword ?? '');
    const newPassword = String(body.newPassword ?? '');
    if (!(await verifyPasswordAsync(currentPassword, auth.user.passwordHash))) {
      recordPasswordFailure(rlKey, now);
      throw new HttpError(401, 'currentPassword is incorrect');
    }
    passwordFailureTracker.delete(rlKey);
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw badRequest('newPassword must be 8..128 characters');
    }
    deps.db.updateUserPassword(auth.user.id, await hashPasswordAsync(newPassword));

    // Invalidate admin_sessions for this user (except current admin cookie if present)
    const cookies = parseCookies(req.headers.cookie);
    const currentAdminCookie = cookies[ADMIN_COOKIE_NAME];
    deps.db.deleteAdminSessionsForUser(
      auth.user.id,
      auth.via === 'admin-session' && currentAdminCookie ? sha256Hex(currentAdminCookie) : null,
    );

    let revokedDevicesCount = 0;
    if (body.revokeOtherDevices === true) {
      const keepDeviceId = auth.device?.id ?? null;
      const otherDevices = deps.db
        .listDevices(auth.user.id)
        .filter((d) => d.id !== keepDeviceId);
      revokedDevicesCount = deps.db.revokeOtherDevices(auth.user.id, keepDeviceId);
      if (!keepDeviceId) {
        deps.boxManager.revokeTicketsForUser(auth.user.id);
        deps.voice?.disconnectUser(auth.user.id);
      } else {
        for (const dev of otherDevices) {
          deps.boxManager.revokeTicketsForDevice(dev.id);
          deps.voice?.disconnectDevice(dev.id);
        }
      }
      deps.bus.disconnectOtherUserDevices(auth.user.id, keepDeviceId);
      const otherTokenHashes = otherDevices.map((d) => d.tokenHash).filter(Boolean);
      if (otherTokenHashes.length > 0) {
        (getMcpServerForDb(deps.db) ?? getMcpServerForBus(deps.bus))?.disconnectTokenHashes(otherTokenHashes);
      }
    }
    sendJson(res, 200, { ok: true, revokedDevicesCount });
    return true;
  }

  if (pathname === '/local/devices' && method === 'GET') {
    const devices = deps.db.listDevices(auth.user.id).map((d) => ({
      id: d.id,
      deviceName: d.deviceName,
      platform: d.platform,
      clientKind: d.clientKind,
      isCurrent: d.id === auth.device?.id,
      revokedAtMs: d.revokedAtMs,
      createdAtMs: d.createdAtMs,
      lastSeenAtMs: d.lastSeenAtMs,
    }));
    sendJson(res, 200, { ok: true, devices });
    return true;
  }

  const selfDevRevokeMatch = /^\/local\/devices\/([^/]+)\/revoke$/.exec(pathname);
  if (selfDevRevokeMatch && method === 'POST') {
    const targetId = decodeURIComponent(selfDevRevokeMatch[1]!);
    const dev = deps.db.getDeviceById(targetId);
    if (!dev || dev.userId !== auth.user.id) {
      throw notFound(`device not found: ${targetId}`);
    }
    deps.db.revokeDevice(targetId);
    deps.boxManager.revokeTicketsForDevice(targetId);
    deps.bus.disconnectDevice(targetId);
    deps.voice?.disconnectDevice(targetId);
    if (dev.tokenHash) {
      (getMcpServerForDb(deps.db) ?? getMcpServerForBus(deps.bus))?.disconnectTokenHashes([dev.tokenHash]);
    }
    sendJson(res, 200, { ok: true, deviceId: targetId });
    return true;
  }

  /* ------------------------- 48-49. Usage ------------------------- */
  if (pathname === '/local/usage' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    if (!validateTimeZone(tz)) throw badRequest('invalid timeZone');
    const period = url.searchParams.get('period') || '7d';
    sendJson(res, 200, buildUsageOverview(deps.db, auth.user.id, auth.user.role, tz, period));
    return true;
  }

  if (pathname === '/local/usage/report' && method === 'GET') {
    const tz = url.searchParams.get('timeZone') || 'UTC';
    if (!validateTimeZone(tz)) throw badRequest('invalid timeZone');
    const range = url.searchParams.get('range') || '7d';
    const from = url.searchParams.get('from') ?? undefined;
    const to = url.searchParams.get('to') ?? undefined;
    const scope = url.searchParams.get('scope') ?? undefined;
    const filters: Record<string, string> = {};
    for (const k of ['model', 'provider', 'profile', 'kind', 'role', 'subagentId', 'agent', 'user', 'status']) {
      const v = url.searchParams.get(k);
      if (v) filters[k] = v;
    }
    const isExportCsv = url.searchParams.get('export') === 'csv';
    const offset = isExportCsv ? 0 : Number(url.searchParams.get('offset') ?? '0') || 0;
    const limit = isExportCsv ? 10_000 : Math.min(500, Number(url.searchParams.get('limit') ?? '100') || 100);

    const report = buildUsageReport(deps.db, auth.user.id, auth.user.role, {
      timeZone: tz,
      range,
      from,
      to,
      scope,
      filters,
      offset,
      limit,
    });

    if (isExportCsv) {
      const csvCell = (val: unknown): string => {
        if (val === null || val === undefined) return '';
        let s = String(val);
        if (typeof val !== 'number') {
          const trimmed = s.trimStart();
          if (s.length > 0 && (CSV_FORMULA_PREFIX_RE.test(s) || CSV_FORMULA_PREFIX_RE.test(trimmed))) {
            s = `'${s}`;
          }
        }
        return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const headers = [
        'id',
        'agentId',
        'providerId',
        'profileId',
        'model',
        'input',
        'output',
        'reasoning',
        'createdAtMs',
        'at',
        'kind',
        'status',
        'agent',
        'userId',
        'user',
        'provider',
        'profile',
        'cached',
        'cacheWrite',
        'total',
        'durationMs',
        'ttftMs',
        'generationMs',
        'cacheHitRate',
        'outputTokensPerSec',
        'totalTokensPerSec',
        'subagentId',
      ];
      const lines = [headers.join(',')];
      for (const r of report.requests.items) {
        lines.push(headers.map((h) => csvCell((r as Record<string, unknown>)[h])).join(','));
      }
      const csv = `\uFEFF${lines.join('\n')}`;
      const filename = 'usage-report.csv';
      const accept = String(req.headers.accept ?? '').toLowerCase();
      if (accept.includes('application/json') && !accept.includes('text/csv')) {
        sendJson(res, 200, {
          ok: true,
          filename,
          csv,
          count: report.requests.items.length,
        });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      });
      res.end(csv);
      return true;
    }

    sendJson(res, 200, report);
    return true;
  }

  if (pathname === '/local/diagnostics/turns' && method === 'GET') {
    const requestedAgentId = url.searchParams.get('agentId')?.trim() || undefined;
    if (requestedAgentId) {
      deps.auth.assertAgentAccess(auth, requestedAgentId);
    }
    const scenario = url.searchParams.get('scenario')?.trim() || undefined;
    const model = url.searchParams.get('model')?.trim() || undefined;
    const range = url.searchParams.get('range') || '7d';
    const nowMs = Date.now();
    const sinceMs =
      range === 'today'
        ? nowMs - 24 * 3600_000
        : range === '30d'
          ? nowMs - 30 * 86_400_000
          : range === 'all'
            ? undefined
            : nowMs - 7 * 86_400_000;
    const limitRaw = Number(url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 50;
    const scopeAll = auth.user.role === 'admin' && url.searchParams.get('scope') === 'all';
    const result = queryTurnDiagnostics(deps.db, {
      agentId: requestedAgentId,
      ...(scopeAll ? {} : { userId: auth.user.id }),
      scenario,
      model,
      sinceMs,
      limit,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/diagnostics/bench' && method === 'GET') {
    const scenario = url.searchParams.get('scenario')?.trim() || undefined;
    const contextTier = url.searchParams.get('contextTier')?.trim() || undefined;
    const model = url.searchParams.get('model')?.trim() || undefined;
    const runs = listProductionBenchRuns(deps.db, {
      scenario,
      contextTier,
      model,
      limit: 100,
    });
    const versions = [...new Set(runs.map((r) => r.hostVersion))];
    const models = [...new Set(runs.map((r) => r.model))];
    const comparisons =
      versions.length >= 2
        ? compareProductionBenchRuns(
            runs.filter((r) => r.hostVersion === versions[1]),
            runs.filter((r) => r.hostVersion === versions[0]),
          )
        : models.length >= 2
          ? compareProductionBenchRuns(
              runs.filter((r) => r.model === models[1]),
              runs.filter((r) => r.model === models[0]),
            )
          : [];
    sendJson(res, 200, {
      ok: true,
      runs,
      trends: buildProductionBenchTrends(runs),
      comparisons,
    });
    return true;
  }

  if (pathname === '/local/diagnostics/health' && method === 'GET') {
    const scopeAll = auth.user.role === 'admin' && url.searchParams.get('scope') === 'all';
    const health = getPluginAndConnectorHealth(deps.db, {
      ...(scopeAll ? { role: 'admin' as const } : { userId: auth.user.id, role: 'member' as const }),
    });
    const alerts = listDiagnosticAlerts(deps.db, {
      ...(scopeAll ? { includeGlobal: true } : { userId: auth.user.id, includeGlobal: false }),
      limit: 25,
    });
    const reports = listDiagnosticReports(deps.db, {
      ...(scopeAll ? { includeGlobal: true } : { userId: auth.user.id, includeGlobal: false }),
      limit: 10,
    });
    sendJson(res, 200, { ok: true, ...health, alerts, reports });
    return true;
  }

  /* ------------------------- 50. Computers & Desktop CUA Relay ------------------------- */
  if ((pathname === '/local/computers/cua/settings' || pathname === '/local/computers/cua/toggle') && (method === 'PATCH' || method === 'POST' || method === 'PUT')) {
    if (auth.user.role !== 'admin') {
      throw forbidden('admin permission required');
    }
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const enabled = body.enabled !== false;
    deps.cuaRelay.setComputerControlEnabled(enabled);
    sendJson(res, 200, { ok: true, enabled });
    return true;
  }

  const cuaStopMatch = /^\/local\/computers\/([^/]+)\/cua\/stop$/.exec(pathname);
  if (cuaStopMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaStopMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID && auth.user.role !== 'admin') {
      throw forbidden('access denied to computer');
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const out = deps.cuaRelay.emergencyStopComputer(
      compId,
      typeof body.reason === 'string' ? body.reason : undefined,
    );
    sendJson(res, 200, out);
    return true;
  }

  const cuaResetStopMatch = /^\/local\/computers\/([^/]+)\/cua\/reset-stop$/.exec(pathname);
  if (cuaResetStopMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaResetStopMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID && auth.user.role !== 'admin') {
      throw forbidden('access denied to computer');
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    sendJson(res, 200, deps.cuaRelay.resetEmergencyStopComputer(compId));
    return true;
  }

  const localCompItemMatch = /^\/local\/computers\/([^/]+)$/.exec(pathname);
  if (localCompItemMatch && (method === 'PATCH' || method === 'PUT')) {
    const compId = decodeURIComponent(localCompItemMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID) {
      if (auth.user.role !== 'admin') throw forbidden('access denied to computer');
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      if (typeof body.cuaEnabled === 'boolean') {
        deps.cuaRelay.setComputerControlEnabled(body.cuaEnabled);
      }
      sendJson(res, 200, { ok: true, computer: deps.cuaRelay.getComputer(compId) });
      return true;
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const nextLabel = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : comp.label;
    const nextCuaEnabled = typeof body.cuaEnabled === 'boolean' ? (body.cuaEnabled ? 1 : 0) : comp.cuaEnabled ? 1 : 0;
    const nextCuaReady = nextCuaEnabled ? (comp.connected ? 1 : 0) : 0;
    deps.db.db
      .prepare('UPDATE registered_computers SET label = ?, cua_enabled = ?, cua_ready = ? WHERE id = ?')
      .run(nextLabel, nextCuaEnabled, nextCuaReady, compId);
    sendJson(res, 200, { ok: true, computer: deps.cuaRelay.getComputer(compId) });
    return true;
  }

  if (pathname === '/local/computers/register' && method === 'POST') {
    const body = (await readJson(req, 128 * 1024)) as Record<string, unknown>;
    const computer = deps.cuaRelay.registerComputer(
      body as Parameters<CuaRelay['registerComputer']>[0],
      auth.user.id,
    );
    sendJson(res, 201, { ok: true, computer });
    return true;
  }

  const cuaPendingMatch = /^\/local\/computers\/([^/]+)\/cua\/pending$/.exec(pathname);
  if (cuaPendingMatch && method === 'GET') {
    const compId = decodeURIComponent(cuaPendingMatch[1]!);
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const rawWait = Number(url.searchParams.get('waitMs') ?? 0);
    const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(25_000, Math.round(rawWait)) : 0;
    if (waitMs > 0) {
      const ac = new AbortController();
      const onClose = () => ac.abort();
      req.once('close', onClose);
      try {
        const commands = await deps.cuaRelay.waitForPending(compId, waitMs, ac.signal);
        if (res.writableEnded || req.destroyed) return true;
        sendJson(res, 200, { ok: true, computerId: compId, commands });
      } finally {
        req.off('close', onClose);
      }
      return true;
    }
    const commands = deps.cuaRelay.pullPending(compId);
    sendJson(res, 200, { ok: true, computerId: compId, commands });
    return true;
  }

  const cuaResultMatch = /^\/local\/computers\/([^/]+)\/cua\/result$/.exec(pathname);
  if (cuaResultMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaResultMatch[1]!);
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 16 * 1024 * 1024)) as Record<string, unknown>;
    const requestId = String(body.requestId ?? body.commandId ?? '');
    if (!requestId) throw badRequest('requestId is required');
    const nestedResult =
      body.result && typeof body.result === 'object' && !Array.isArray(body.result)
        ? (body.result as Record<string, unknown>)
        : null;
    const resultObj: Record<string, unknown> = nestedResult ? { ...nestedResult } : { ...body };
    // Desktop clients also place the full output in top-level metadata for
    // legacy consumers. Carry it into submitResult when the nested result has
    // no metadata of its own; submitResult keeps only distinct entries, so
    // the duplicate copy (including any screenshot) is not forwarded twice.
    if (
      body.metadata &&
      typeof body.metadata === 'object' &&
      !Array.isArray(body.metadata) &&
      resultObj.metadata === undefined
    ) {
      resultObj.metadata = body.metadata;
    }
    sendJson(res, 200, deps.cuaRelay.submitResult(compId, requestId, resultObj));
    return true;
  }

  const cuaExecMatch = /^\/local\/computers\/([^/]+)\/cua$/.exec(pathname);
  if (cuaExecMatch && method === 'POST') {
    const compId = decodeURIComponent(cuaExecMatch[1]!);
    if (compId === HOST_LOCAL_COMPUTER_ID && auth.user.role !== 'admin') {
      throw forbidden('access denied to computer');
    }
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (auth.user.role !== 'admin' && (!comp.userId || comp.userId !== auth.user.id)) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const action = String(body.action ?? body.command ?? 'screenshot');
    const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15_000;
    const { action: _a, command: _c, timeoutMs: _t, args: rawArgs, ...rest } = body;
    const dispatchArgs =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? { ...rest, ...(rawArgs as Record<string, unknown>) }
        : rest;
    const result = await deps.cuaRelay.dispatchCommand(compId, action, dispatchArgs, timeoutMs, {
      userId: auth.user.id,
      role: auth.user.role,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/computers' && method === 'GET') {
    const resolved = deps.boxManager.resolveBoxForUser(auth.user.id);
    const isAdmin = auth.user.role === 'admin';
    const isHostMode = resolved.kind === 'host' || (isAdmin && deps.boxManager.getMode() === 'host');
    const settings = deps.db.getHostSettings(auth.user.id);
    const registered = deps.cuaRelay.listComputers(auth.user.id, auth.user.role);

    const extraComputers: Record<string, unknown>[] = [];
    if (isHostMode) {
      if (isAdmin) {
        const hostComp = deps.cuaRelay.getHostComputer();
        if (hostComp) {
          extraComputers.push({
            ...hostComp,
            updatedAtMs: Date.now(),
            localToolPermission: resolveLocalToolPermission(settings, HOST_LOCAL_COMPUTER_ID),
          });
        } else {
          const hostCap = detectHostGuiCapabilities(deps.boxManager.getConfig().hostGuiEnabled);
          extraComputers.push({
            id: HOST_LOCAL_COMPUTER_ID,
            label: `${os.hostname()} (Host)`,
            hostname: os.hostname(),
            connected: true,
            online: true,
            platform: `${process.platform}/${process.arch}`,
            cuaEnabled: hostCap.available,
            cuaReady: hostCap.available,
            updatedAtMs: Date.now(),
            capabilities: hostCap.available
              ? ['cua', 'cua-v2', 'screen', 'input', 'accessibility', 'gui', 'exec', 'files']
              : ['exec', 'files'],
            tools: CUA_DRIVER_TOOLS,
            localToolPermission: resolveLocalToolPermission(settings, HOST_LOCAL_COMPUTER_ID),
          });
        }
      }
    } else if (resolved.kind === 'box' && resolved.endpoint) {
      const endpoint = resolved.endpoint;
      let boxConnected = false;
      let boxCuaReady = false;
      let boxPlatform: string = process.platform;
      try {
        const boxClient = deps.boxManager.getClientForResolvedBox(resolved);
        const h = boxClient ? await boxClient.health(Boolean(endpoint.token), 1500) : null;
        boxConnected = Boolean(h?.ready);
        const services = h?.services as { window?: { available?: boolean } } | undefined;
        boxCuaReady = Boolean(services?.window?.available ?? h?.ready);
        if (typeof h?.os === 'string') {
          boxPlatform = typeof h.arch === 'string' ? `${h.os}/${h.arch}` : h.os;
        }
      } catch {
        boxConnected = false;
        boxCuaReady = false;
      }
      extraComputers.push({
        id: 'boxd-primary',
        label: 'BoxD Execution Computer',
        connected: boxConnected,
        platform: boxPlatform,
        cuaEnabled: true,
        cuaReady: boxCuaReady,
        updatedAtMs: Date.now(),
        capabilities: ['gui', 'exec', 'files', 'vnc'],
        localToolPermission: resolveLocalToolPermission(settings, 'boxd-primary'),
      });
    } else if (isAdmin) {
      extraComputers.push({
        id: 'local-virtual',
        label: 'Local Host Computer',
        connected: true,
        platform: process.platform,
        cuaEnabled: false,
        cuaReady: false,
        updatedAtMs: Date.now(),
        capabilities: ['gui', 'exec'],
        localToolPermission: resolveLocalToolPermission(settings, 'local-virtual'),
      });
    }

    const computerControlEnabled = deps.cuaRelay.isComputerControlEnabled();
    sendJson(res, 200, {
      available: true,
      computerControlEnabled,
      cuaPluginEnabled: computerControlEnabled,
      hostLocalAvailable: auth.user.role === 'admin' ? deps.cuaRelay.isHostCuaAvailable() : false,
      computers: [
        ...registered.map((c) => ({
          ...c,
          localToolPermission: resolveLocalToolPermission(settings, c.id),
        })),
        ...extraComputers,
      ],
    });
    return true;
  }


  return false;
}
