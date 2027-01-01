import os from 'node:os';
import { InstaboxClient, InstaboxError, onboardInstabox, validateInstaboxApiKey, validateInstaboxBaseUrl } from '../../../box/instabox.js';
import { assertNoPersistedApiKey, redactBoxSecrets } from '../../../box/registry.js';
import { badRequest, forbidden, notFound, readJson, sendJson } from '../../../util/http.js';
import type { AdminRouteContext } from './context.js';

function isLoopbackInstaboxUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function shouldAllowInsecureInstabox(rawAllow: unknown, rawBaseUrl?: string): boolean {
  if (rawAllow !== true) return false;
  if (isLoopbackInstaboxUrl(rawBaseUrl)) return true;
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.ROKBOT_ALLOW_INSECURE_INSTABOX === '1'
  );
}

function requireAdminOwnedComputer(
  deps: AdminRouteContext['deps'],
  compId: string,
  userId: string,
) {
  const existing = deps.cuaRelay.getComputer(compId);
  if (!existing) throw notFound(`computer not found: ${compId}`);
  if (existing.userId && existing.userId !== userId) {
    throw forbidden(`Access denied to computer ${compId}`);
  }
  return existing;
}

export async function handleAdminComputersBoxesRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, method, sub, auth, deps } = ctx;

  if (sub === '/computers' && method === 'GET') {
    const enabled = deps.cuaRelay.isComputerControlEnabled();
    sendJson(res, 200, {
      ok: true,
      computerControlEnabled: enabled,
      cuaPluginEnabled: enabled,
      computers: deps.cuaRelay.listComputersWithHost(auth.user.id, 'admin'),
    });
    return true;
  }

  if (sub === '/computers/cua/settings' && (method === 'PATCH' || method === 'POST' || method === 'PUT')) {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const enabled = body.enabled !== false;
    deps.cuaRelay.setComputerControlEnabled(enabled);
    sendJson(res, 200, { ok: true, enabled });
    return true;
  }

  const adminCuaStopMatch = /^\/computers\/([^/]+)\/cua\/stop$/.exec(sub);
  if (adminCuaStopMatch && method === 'POST') {
    const compId = decodeURIComponent(adminCuaStopMatch[1]!);
    requireAdminOwnedComputer(deps, compId, auth.user.id);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    sendJson(
      res,
      200,
      deps.cuaRelay.emergencyStopComputer(compId, typeof body.reason === 'string' ? body.reason : undefined),
    );
    return true;
  }

  const adminCuaResetStopMatch = /^\/computers\/([^/]+)\/cua\/reset-stop$/.exec(sub);
  if (adminCuaResetStopMatch && method === 'POST') {
    const compId = decodeURIComponent(adminCuaResetStopMatch[1]!);
    requireAdminOwnedComputer(deps, compId, auth.user.id);
    sendJson(res, 200, deps.cuaRelay.resetEmergencyStopComputer(compId));
    return true;
  }

  const computerItemMatch = /^\/computers\/([^/]+)$/.exec(sub);
  if (computerItemMatch) {
    const compId = decodeURIComponent(computerItemMatch[1]!);
    if (method === 'PATCH' || method === 'PUT') {
      const existing = requireAdminOwnedComputer(deps, compId, auth.user.id);
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const nextLabel = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : existing.label;
      const nextCuaEnabled = typeof body.cuaEnabled === 'boolean' ? (body.cuaEnabled ? 1 : 0) : existing.cuaEnabled ? 1 : 0;
      const nextCuaReady = nextCuaEnabled ? (existing.connected ? 1 : 0) : 0;
      deps.db.db
        .prepare('UPDATE registered_computers SET label = ?, cua_enabled = ?, cua_ready = ? WHERE id = ?')
        .run(nextLabel, nextCuaEnabled, nextCuaReady, compId);
      sendJson(res, 200, { ok: true, computer: deps.cuaRelay.getComputer(compId) });
      return true;
    }
    if (method === 'DELETE') {
      requireAdminOwnedComputer(deps, compId, auth.user.id);
      const resDel = deps.db.db.prepare('DELETE FROM registered_computers WHERE id = ?').run(compId);
      if (resDel.changes === 0) throw notFound(`computer not found: ${compId}`);
      sendJson(res, 200, { ok: true, id: compId });
      return true;
    }
  }

  const adminCuaMatch = /^\/computers\/([^/]+)\/cua$/.exec(sub);
  if (adminCuaMatch && method === 'POST') {
    const compId = decodeURIComponent(adminCuaMatch[1]!);
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const action = String(body.action ?? body.command ?? 'screenshot');
    let timeoutMs = 15_000;
    if (body.timeoutMs !== undefined) {
      if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs)) {
        throw badRequest('timeoutMs must be a finite number');
      }
      timeoutMs = Math.max(1_000, Math.min(120_000, Math.floor(body.timeoutMs)));
    }
    const result = await deps.cuaRelay.dispatchCommand(
      compId,
      action,
      body,
      timeoutMs,
      { userId: auth.user.id, role: 'admin' },
    );
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/tenant-box-policy' && method === 'GET') {
    sendJson(res, 200, { ok: true, policy: deps.boxManager.getTenantBoxPolicy() });
    return true;
  }

  if (sub === '/tenant-box-policy' && (method === 'PUT' || method === 'POST' || method === 'PATCH')) {
    const body = await readJson(req, 64 * 1024);
    const policy = deps.boxManager.updateTenantBoxPolicy(body);
    deps.bus.publish('host-settings', { fields: ['tenantBoxPolicy'] });
    deps.db.recordSecurityAudit({
      eventType: 'admin_tenant_box_policy_updated',
      actorUserId: auth.user.id,
      targetId: policy.mode,
      outcome: 'allowed',
      detail: { mode: policy.mode },
    });
    sendJson(res, 200, { ok: true, policy });
    return true;
  }

  if (sub === '/boxes' && method === 'GET') {
    const regBoxes = deps.boxManager.listRegisteredBoxes();
    const defaultBox = regBoxes.find((b) => b.isDefault && b.enabled) ?? regBoxes.find((b) => b.enabled) ?? null;
    sendJson(res, 200, {
      ok: true,
      mode: deps.boxManager.getMode(),
      defaultBoxId: defaultBox?.id ?? null,
      providerKinds: ['local', 'remote', 'instabox'],
      boxes: regBoxes,
      bindings: deps.boxManager.listBotBindings(),
      botWorkspaceDirs: deps.boxManager.listBotWorkspaceDirs(),
      botAllowedRoots: deps.boxManager.listBotAllowedRoots(),
      userBoxes: deps.boxManager.listUserBoxes(),
      tenantBoxPolicy: deps.boxManager.getTenantBoxPolicy(),
      runtimeBoxes: deps.boxManager.listBoxes().map(({ token, ...rest }) => ({
        ...rest,
        hasToken: Boolean(token),
      })),
    });
    return true;
  }

  if (sub === '/boxes' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const box = deps.boxManager.addRegisteredBox(body);
    deps.bus.publish('forever-box', { boxId: box.id, updatedAtMs: Date.now() });
    deps.db.recordSecurityAudit({
      eventType: 'admin_box_registered',
      actorUserId: auth.user.id,
      targetId: box.id,
      outcome: 'allowed',
      detail: { kind: box.kind, name: box.name, isDefault: box.isDefault },
    });
    sendJson(res, 201, { ok: true, box });
    return true;
  }

  if (sub === '/boxes/instabox/machines' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    try {
      const apiKey = validateInstaboxApiKey(body.apiKey);
      const rawBaseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined;
      const allowInsecureForTest = shouldAllowInsecureInstabox(body.allowInsecureForTest, rawBaseUrl);
      const baseUrl = rawBaseUrl
        ? validateInstaboxBaseUrl(rawBaseUrl, allowInsecureForTest)
        : undefined;
      const client = new InstaboxClient({
        apiKey,
        baseUrl,
        allowInsecureForTest,
        fetchImpl: deps.boxManager.getFetchImpl(),
      });
      const machines = await client.listMachines();
      sendJson(res, 200, { ok: true, machines });
    } catch (err) {
      if (err instanceof InstaboxError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: redactBoxSecrets(err.message),
          ...(err.detail ? { detail: err.detail } : {}),
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  if ((sub === '/boxes/instabox' || sub === '/execution/instabox') && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    try {
      // API key stays strictly in memory for the duration of this request.
      const apiKey = validateInstaboxApiKey(body.apiKey);
      const rawBaseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined;
      const allowInsecureForTest = shouldAllowInsecureInstabox(body.allowInsecureForTest, rawBaseUrl);
      const baseUrl = rawBaseUrl
        ? validateInstaboxBaseUrl(rawBaseUrl, allowInsecureForTest)
        : undefined;
      const specRaw = body.spec && typeof body.spec === 'object' ? (body.spec as Record<string, unknown>) : undefined;
      const result = await onboardInstabox(
        {
          apiKey,
          baseUrl,
          name: typeof body.name === 'string' ? body.name.trim() : undefined,
          machineId: typeof body.machineId === 'string' ? body.machineId.trim() : undefined,
          snapshotId: typeof body.snapshotId === 'string' ? body.snapshotId.trim() : undefined,
          templateId: typeof body.templateId === 'string' ? body.templateId.trim() : undefined,
          boxImage: typeof body.boxImage === 'string' && body.boxImage.trim() ? body.boxImage.trim() : undefined,
          spec: specRaw
            ? {
                ...(specRaw.vcpus !== undefined ? { vcpus: Number(specRaw.vcpus) } : {}),
                ...(specRaw.memMiB !== undefined ? { memMiB: Number(specRaw.memMiB) } : {}),
                ...(specRaw.rootDiskGiB !== undefined ? { rootDiskGiB: Number(specRaw.rootDiskGiB) } : {}),
                ...(specRaw.persistentDiskGiB !== undefined
                  ? { persistentDiskGiB: Number(specRaw.persistentDiskGiB) }
                  : {}),
              }
            : undefined,
          gatewayPort: body.gatewayPort !== undefined ? Number(body.gatewayPort) : undefined,
          desktopPort: body.desktopPort !== undefined ? Number(body.desktopPort) : undefined,
          rotateToken: body.rotateToken === true,
          verifyHealth: body.verifyHealth !== false,
          healthAttempts: body.healthAttempts !== undefined ? Number(body.healthAttempts) : undefined,
          healthRetryDelayMs: body.healthRetryDelayMs !== undefined ? Number(body.healthRetryDelayMs) : undefined,
          allowInsecureForTest,
        },
        { fetchImpl: deps.boxManager.getFetchImpl() },
      );

      const box = deps.boxManager.upsertInstaboxRegisteredBox({
        machineId: result.machine.id,
        name: result.machine.name,
        endpointUrl: result.endpoint,
        nodeToken: result.nodeToken,
        edgeCookie: result.edgeCookie,
        gatewayPort: result.gatewayPort,
        desktopReady: result.desktopReady,
        ok: result.ok,
        lastError: result.ok ? null : (typeof result.health?.error === 'string' ? result.health.error : 'Health check pending'),
        setAsDefault: body.setAsDefault === true,
      });

      if (typeof body.assignBotId === 'string' && body.assignBotId.trim()) {
        deps.boxManager.setBotBinding(body.assignBotId.trim(), box.id);
      }
      if (typeof body.assignUserId === 'string' && body.assignUserId.trim()) {
        deps.boxManager.updateUserBoxConfig(body.assignUserId.trim(), { executionBoxId: box.id, enabled: true });
      }

      deps.bus.publish('forever-box', { boxId: box.id, updatedAtMs: Date.now() });
      deps.db.recordSecurityAudit({
        eventType: 'admin_instabox_onboarded',
        actorUserId: auth.user.id,
        targetId: box.id,
        outcome: result.ok ? 'allowed' : 'error',
        detail: {
          boxId: box.id,
          machineId: result.machine.id,
          created: result.created,
          ok: result.ok,
          desktopReady: result.desktopReady,
          setAsDefault: body.setAsDefault === true,
        },
      });
      sendJson(res, 200, {
        ok: result.ok,
        created: result.created,
        source: result.source,
        machine: result.machine,
        endpoint: result.endpoint,
        access: result.access,
        gatewayPort: result.gatewayPort,
        rotated: result.rotated,
        desktopReady: result.desktopReady,
        health: result.health,
        box,
      });
    } catch (err) {
      if (err instanceof InstaboxError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: redactBoxSecrets(err.message),
          ...(err.detail ? { detail: err.detail } : {}),
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  const boxItemMatch = /^\/boxes\/([^/]+)(?:\/(default|test))?$/.exec(sub);
  if (boxItemMatch) {
    const boxId = decodeURIComponent(boxItemMatch[1]!);
    const action = boxItemMatch[2];
    if (!action) {
      if (method === 'GET') {
        const box = deps.boxManager.getRegisteredBox(boxId);
        if (!box) throw notFound(`box not found: ${boxId}`);
        sendJson(res, 200, { ok: true, box });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        assertNoPersistedApiKey(body, 'box');
        const box = deps.boxManager.updateRegisteredBox(boxId, body);
        deps.bus.publish('forever-box', { boxId: box.id, updatedAtMs: Date.now() });
        sendJson(res, 200, { ok: true, box });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = deps.boxManager.removeRegisteredBox(boxId);
        deps.bus.publish('forever-box', { boxId, removed: true, updatedAtMs: Date.now() });
        sendJson(res, 200, deleted);
        return true;
      }
    }
    if (action === 'default' && method === 'POST') {
      const box = deps.boxManager.setDefaultRegisteredBox(boxId);
      deps.bus.publish('forever-box', { defaultBoxId: box.id, updatedAtMs: Date.now() });
      sendJson(res, 200, { ok: true, defaultBoxId: box.id, box });
      return true;
    }
    if (action === 'test' && method === 'POST') {
      const tested = await deps.boxManager.testRegisteredBox(boxId);
      sendJson(res, 200, tested);
      return true;
    }
  }

  const botBoxMatch = /^\/(?:bots|agents)\/([^/]+)\/box$/.exec(sub);
  if (botBoxMatch) {
    const botId = decodeURIComponent(botBoxMatch[1]!);
    deps.auth.assertAgentAccess(auth, botId);
    if (method === 'GET') {
      const caps = deps.boxManager.resolveExecutionCapabilitiesForAgent(botId);
      sendJson(res, 200, {
        ok: true,
        botId,
        executionBoxId: deps.boxManager.getBotBinding(botId),
        workspaceDir: deps.boxManager.getBotWorkspaceDir(botId),
        allowedRoots: deps.boxManager.getBotAllowedRoots(botId),
        effectiveWorkspaceRoot: caps.workspaceRoot ?? null,
        resolved: caps.resolved,
      });
      return true;
    }
    if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
      const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
      const hasExecutionBoxId = Object.prototype.hasOwnProperty.call(body, 'executionBoxId');
      const hasWorkspaceDir = Object.prototype.hasOwnProperty.call(body, 'workspaceDir');
      const hasAllowedRoots = Object.prototype.hasOwnProperty.call(body, 'allowedRoots');
      if (body.executionBoxId === 'host') {
        const ag = deps.db.getAgentRecord(botId);
        const ownerRole = ag ? deps.db.getUserById(ag.ownerUserId)?.role : undefined;
        if (ownerRole !== 'admin') {
          throw forbidden('host execution mode is restricted to admin-owned bots');
        }
      }
      if (hasWorkspaceDir && body.workspaceDir !== null && body.workspaceDir !== '') {
        const ag = deps.db.getAgentRecord(botId);
        const ownerRole = ag ? deps.db.getUserById(ag.ownerUserId)?.role : undefined;
        if (ownerRole !== 'admin') {
          throw forbidden('host workspaceDir override is restricted to admin-owned bots');
        }
      }
      if (hasAllowedRoots) {
        const rawRoots = body.allowedRoots;
        const isEmpty =
          rawRoots === null ||
          rawRoots === undefined ||
          (Array.isArray(rawRoots) && rawRoots.length === 0) ||
          (typeof rawRoots === 'string' && rawRoots.trim() === '');
        if (!isEmpty) {
          const ag = deps.db.getAgentRecord(botId);
          const ownerRole = ag ? deps.db.getUserById(ag.ownerUserId)?.role : undefined;
          if (ownerRole !== 'admin') {
            throw forbidden('host allowedRoots override is restricted to admin-owned bots');
          }
        }
      }
      const updated = deps.boxManager.updateBotBoxConfig(botId, {
        ...(hasExecutionBoxId ? { executionBoxId: body.executionBoxId } : {}),
        ...(hasWorkspaceDir ? { workspaceDir: body.workspaceDir } : {}),
        ...(hasAllowedRoots ? { allowedRoots: body.allowedRoots } : {}),
      });
      deps.bus.publish('forever-box', {
        agentId: botId,
        executionBoxId: updated.executionBoxId,
        workspaceDir: updated.workspaceDir,
        allowedRoots: updated.allowedRoots,
        updatedAtMs: Date.now(),
      });
      const caps = deps.boxManager.resolveExecutionCapabilitiesForAgent(botId);
      sendJson(res, 200, {
        ok: true,
        ...updated,
        effectiveWorkspaceRoot: caps.workspaceRoot ?? null,
        resolved: caps.resolved,
      });
      return true;
    }
    if (method === 'DELETE') {
      const cleared = deps.boxManager.clearBotBinding(botId);
      deps.bus.publish('forever-box', {
        agentId: botId,
        executionBoxId: null,
        workspaceDir: null,
        updatedAtMs: Date.now(),
      });
      const caps = deps.boxManager.resolveExecutionCapabilitiesForAgent(botId);
      sendJson(res, 200, {
        ok: true,
        ...cleared,
        effectiveWorkspaceRoot: caps.workspaceRoot ?? null,
        resolved: caps.resolved,
      });
      return true;
    }
  }

  if (sub === '/box/config' && method === 'GET') {
    const defaultBox = deps.boxManager.getDefaultRegisteredBox();
    sendJson(res, 200, {
      ok: true,
      mode: deps.boxManager.getMode(),
      defaultBoxId: defaultBox?.id ?? null,
      defaultBox,
      config: deps.boxManager.getPublicConfig(),
      runtime: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
      },
    });
    return true;
  }

  if (sub === '/box/config' && (method === 'PUT' || method === 'POST')) {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const next = deps.boxManager.updateConfig(body as Parameters<typeof deps.boxManager.updateConfig>[0]);
    deps.bus.publish('host-settings', { fields: ['boxMode', 'boxConfig'] });
    deps.bus.publish('forever-box', { mode: next.mode, updatedAtMs: Date.now() });
    deps.db.recordSecurityAudit({
      eventType: 'admin_box_config_updated',
      actorUserId: auth.user.id,
      targetId: next.mode,
      outcome: 'allowed',
      detail: {
        mode: next.mode,
        hostFullFs: next.hostFullFs,
        hostGuiEnabled: next.hostGuiEnabled,
        hostWorkspaceIsolation: next.hostWorkspaceIsolation,
      },
    });
    sendJson(res, 200, {
      ok: true,
      mode: deps.boxManager.getMode(),
      config: deps.boxManager.getPublicConfig(),
    });
    return true;
  }

  if (sub === '/box/doctor' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'main';
    const boxId = typeof body.boxId === 'string' && body.boxId.trim() ? body.boxId.trim() : undefined;
    const doctor = await deps.boxManager.doctor(agentId, boxId);
    sendJson(res, 200, { ok: true, mode: deps.boxManager.getMode(), doctor });
    return true;
  }


  return false;
}
