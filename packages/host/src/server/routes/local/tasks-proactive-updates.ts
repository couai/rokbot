import { randomBytes } from 'node:crypto';

import { parseAcceptLanguageHeader } from '@rokbot/protocol';

import { ProactiveEngine } from '../../../kernel/proactive.js';
import { hasHarmonyDevice, recentHarmonyRuns } from '../../../storage/harmony-runs.js';

import { badRequest, forbidden, HttpError, notFound, readBody, readJson, sendJson } from '../../../util/http.js';
import { newToken, uuid } from '../../../util/ids.js';

import {
  executeMigrationImport,
  MAX_MIGRATION_PACKAGES,
  MAX_MIGRATION_TOTAL_BYTES,
  MAX_MIGRATION_UPLOAD_BYTES,
  parseMigrationPayload,
  type ParsedMigrationPackage,
} from '../../migrate.js';
import { HOST_VERSION } from '../../rpc.js';

import { migrateUploadLimiter, inferPersonaArchetype, isWithinQuietHours, type LocalRouteContext } from './helpers.js';
import { DEFAULT_PROACTIVE_DEFAULTS, mapCanonicalProactiveMode, readProactiveBotRow, upsertProactiveBotRow } from '../../proactive-bot-helpers.js';

const SPEEDTEST_TEMPLATE_CHUNK = randomBytes(64 * 1024);
const MAX_ACTIVE_MIGRATE_TOKENS = 50;

function isMigrationTokenDead(tok: Record<string, unknown>, nowMs: number): boolean {
  if (tok.active === false || tok.revokedAt) return true;
  const exp = typeof tok.expiresAt === 'number' ? tok.expiresAt : Number(tok.expiresAt ?? 0);
  return Number.isFinite(exp) && exp > 0 && exp <= nowMs;
}

function isMigrationPackageExpired(pkg: ParsedMigrationPackage, nowMs: number): boolean {
  const rec = pkg as unknown as { expiresAt?: unknown; expiresAtMs?: unknown };
  const exp =
    typeof rec.expiresAt === 'number'
      ? rec.expiresAt
      : typeof rec.expiresAtMs === 'number'
        ? rec.expiresAtMs
        : 0;
  return Number.isFinite(exp) && exp > 0 && exp <= nowMs;
}

function getMigrateScopeByteLength(
  db: LocalRouteContext['deps']['db'],
  scope: string,
  parsedFallback: unknown,
): number {
  const row = db.db
    .prepare('SELECT LENGTH(CAST(settings_json AS BLOB)) AS bytes FROM host_settings WHERE scope = ?')
    .get(scope) as { bytes?: unknown } | undefined;
  if (row && typeof row.bytes === 'number' && Number.isFinite(row.bytes)) {
    return row.bytes;
  }
  return Buffer.byteLength(JSON.stringify(parsedFallback), 'utf8');
}

function buildSpeedtestPayload(bytes: number): Buffer {
  if (bytes <= SPEEDTEST_TEMPLATE_CHUNK.length) {
    return SPEEDTEST_TEMPLATE_CHUNK.subarray(0, bytes);
  }
  const out = Buffer.allocUnsafe(bytes);
  for (let off = 0; off < bytes; off += SPEEDTEST_TEMPLATE_CHUNK.length) {
    const end = Math.min(bytes, off + SPEEDTEST_TEMPLATE_CHUNK.length);
    SPEEDTEST_TEMPLATE_CHUNK.copy(out, off, 0, end - off);
  }
  return out;
}

export async function handleLocalTasksProactiveUpdatesRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps, origin } = ctx;
  const harmony = auth.device?.platform === 'harmonyos' || auth.device?.clientKind === 'harmonyos';

  /* ------------------------- 66-72. Tasks & Proactive ------------------------- */
  if (pathname === '/local/tasks/overview' && method === 'GET') {
    const allItems = deps.db.getTasksOverview(auth.user.id, auth.user.role, harmony);
    const filter = (url.searchParams.get('filter') ?? '').toLowerCase();
    const agentId = url.searchParams.get('agentId') ?? '';
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const items = allItems.filter((it) => {
      if (agentId && it.agentId !== agentId) return false;
      if (q && !String(it.name ?? '').toLowerCase().includes(q)) return false;
      if (filter === 'open') return Number(it.openTaskCount ?? 0) > 0;
      if (filter === 'blocked' || filter === 'review') return Number(it.blockedTaskCount ?? 0) > 0;
      if (filter === 'running') return Boolean(it.isRunning);
      return true;
    });
    sendJson(res, 200, { ok: true, items });
    return true;
  }

  const tasksMatch = /^\/local\/tasks\/([^/]+)(\/mutate|\/nudge)?$/.exec(pathname);
  if (tasksMatch) {
    const agentId = decodeURIComponent(tasksMatch[1]!);
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    if (!tasksMatch[2] && method === 'GET') {
      const snapshot = deps.db.getAgentProgressSnapshot(agentId);
      const history = harmony && url.searchParams.get('history') === '1' && hasHarmonyDevice(deps.db, rec.ownerUserId);
      sendJson(res, 200, {
        ok: true,
        snapshot: snapshot && history ? {
          ...snapshot,
          recentRuns: recentHarmonyRuns(deps.db, agentId).filter((run) => run.state === 'ended').slice(0, 20),
        } : snapshot,
      });
      return true;
    }
    if (tasksMatch[2] === '/mutate' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const snapshot = deps.db.mutateAgentTask(agentId, {
        op: String(body.op ?? ''),
        id: typeof body.id === 'string' ? body.id : undefined,
        key: typeof body.key === 'string' ? body.key : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        status: typeof body.status === 'string' ? body.status : undefined,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        done: typeof body.done === 'boolean' ? body.done : undefined,
        read: typeof body.read === 'boolean' ? body.read : undefined,
        pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      });
      deps.bus.publish('task-progress', { agentId, snapshot }, { ownerUserId: rec.ownerUserId, agentId });
      deps.bus.publish('todos', { agentId, items: snapshot.tasks }, { ownerUserId: rec.ownerUserId, agentId });
      const updated = deps.db.getAgentRecord(agentId);
      if (updated) {
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agentId, agent: await deps.db.toAgentSummaryAsync(updated, false) },
          { ownerUserId: updated.ownerUserId, agentId },
        );
      }
      sendJson(res, 200, { ok: true, snapshot });
      return true;
    }
    if (tasksMatch[2] === '/nudge' && method === 'POST') {
      const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const snapshot = deps.db.getAgentProgressSnapshot(agentId)!;
      const openTasks = snapshot.tasks.filter((t) => !t.done && t.status !== 'canceled');
      const customNote =
        (typeof body.note === 'string' && body.note.trim()) ||
        (typeof body.prompt === 'string' && body.prompt.trim());
      const nudgePrompt =
        customNote ||
        (openTasks.length > 0
          ? `Task check-in: please update status on ${openTasks.map((t) => `"${t.title}" (${t.status})`).slice(0, 5).join(', ')}.`
          : `Status check-in for ${rec.name}.`);
      deps.kernel.sendPrompt({
        agentId,
        userId: auth.user.id,
        clientNonce: uuid(),
        prompt: nudgePrompt,
        recordHabit: false,
      });
      sendJson(res, 200, { ok: true, nudged: true, snapshot });
      return true;
    }
  }

  if (pathname === '/local/proactive/settings' && (method === 'GET' || method === 'PUT')) {
    const defaultsKey = `proactive_defaults:${auth.user.id}`;
    let defaults = {
      ...DEFAULT_PROACTIVE_DEFAULTS,
      ...deps.db.getJsonScope<Partial<typeof DEFAULT_PROACTIVE_DEFAULTS>>(defaultsKey, {}),
    };

    if (method === 'PUT') {
      const patch = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const incomingRaw =
        patch.settings && typeof patch.settings === 'object' ? (patch.settings as Record<string, unknown>) : patch;
      const flatDefaultsPatch: Record<string, unknown> = {};
      for (const k of [
        'enabled',
        'mode',
        'personaAdapt',
        'proactiveCallEnabled',
        'quietHours',
        'maxDailyPerBot',
        'minIntervalMinutes',
        'checkInIntervalMinutes',
        'milestoneReportMinutes',
        'backoffAfterUnanswered',
      ]) {
        if (incomingRaw[k] !== undefined) flatDefaultsPatch[k] = incomingRaw[k];
      }
      const dPatch =
        incomingRaw.defaults && typeof incomingRaw.defaults === 'object'
          ? { ...flatDefaultsPatch, ...(incomingRaw.defaults as Record<string, unknown>) }
          : Object.keys(flatDefaultsPatch).length > 0
            ? flatDefaultsPatch
            : null;
      const incoming = incomingRaw;
      if (dPatch) {
        defaults = {
          ...defaults,
          ...(typeof dPatch.enabled === 'boolean' ? { enabled: dPatch.enabled } : {}),
          ...(dPatch.mode !== undefined
            ? { mode: mapCanonicalProactiveMode(dPatch.mode) === 'inherit' ? defaults.mode : (mapCanonicalProactiveMode(dPatch.mode) as 'off' | 'task_only' | 'full') }
            : {}),
          ...(typeof dPatch.personaAdapt === 'boolean' ? { personaAdapt: dPatch.personaAdapt } : {}),
          ...(typeof dPatch.proactiveCallEnabled === 'boolean' ? { proactiveCallEnabled: dPatch.proactiveCallEnabled } : {}),
          ...(dPatch.quietHours && typeof dPatch.quietHours === 'object'
            ? {
                quietHours: {
                  ...defaults.quietHours,
                  ...(dPatch.quietHours as { enabled?: boolean; start?: string; end?: string }),
                },
              }
            : {}),
          ...(typeof dPatch.maxDailyPerBot === 'number' ? { maxDailyPerBot: Math.max(0, Math.round(dPatch.maxDailyPerBot)) } : {}),
          ...(typeof dPatch.minIntervalMinutes === 'number' ? { minIntervalMinutes: Math.max(1, Math.round(dPatch.minIntervalMinutes)) } : {}),
          ...(typeof dPatch.checkInIntervalMinutes === 'number' ? { checkInIntervalMinutes: Math.max(1, Math.round(dPatch.checkInIntervalMinutes)) } : {}),
          ...(typeof dPatch.milestoneReportMinutes === 'number' ? { milestoneReportMinutes: Math.max(1, Math.round(dPatch.milestoneReportMinutes)) } : {}),
          ...(typeof dPatch.backoffAfterUnanswered === 'number' ? { backoffAfterUnanswered: Math.max(1, Math.round(dPatch.backoffAfterUnanswered)) } : {}),
        };
        deps.db.setJsonScope(defaultsKey, defaults);
      }
      if (incoming.bots && typeof incoming.bots === 'object') {
        for (const [botId, botCfg] of Object.entries(incoming.bots as Record<string, unknown>)) {
          if (!botCfg || typeof botCfg !== 'object') continue;
          const accessible = deps.db.canUserAccessAgent(auth.user.id, auth.user.role, botId);
          if (!accessible) continue;
          upsertProactiveBotRow(deps.db, botId, botCfg as Record<string, unknown>);
        }
      }
    }

    const agents = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
    const cfgRows = deps.db.db
      .prepare(
        `SELECT p.* FROM proactive_configs p
         INNER JOIN agents a ON a.id = p.agent_id
         WHERE a.owner_user_id = ?`,
      )
      .all(auth.user.id) as Record<string, unknown>[];
    const cfgByAgent = new Map<string, Record<string, unknown>>();
    for (const r of cfgRows) cfgByAgent.set(String(r.agent_id), r);

    const history = deps.db.getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, []);
    const sentByAgent = new Map<string, number[]>();
    for (const h of history) {
      if (h.decision !== 'sent') continue;
      const aid = typeof h.agentId === 'string' ? h.agentId : '';
      if (!aid) continue;
      let list = sentByAgent.get(aid);
      if (!list) {
        list = [];
        sentByAgent.set(aid, list);
      }
      list.push(Number(h.atMs ?? 0));
    }

    const proactiveEngine = new ProactiveEngine(deps.db);
    const agentsWithSent = agents
      .filter((ag) => (sentByAgent.get(ag.id)?.length ?? 0) > 0)
      .map((ag) => ag.id);
    const lastUserInteractionByAgent = (
      proactiveEngine as unknown as {
        getLastUserInteractionAtMsBatch(agentIds: string[]): Map<string, number>;
      }
    ).getLastUserInteractionAtMsBatch(agentsWithSent);
    const startOfTodayMs = new Date().setHours(0, 0, 0, 0);
    const botsMap: Record<string, Record<string, unknown>> = {};
    const botsList = agents.map((ag) => {
      const botCfg = readProactiveBotRow(deps.db, ag.id, {
        row: cfgByAgent.get(ag.id) ?? null,
        agent: ag,
        includeDegradation: false,
      });
      if (botCfg) {
        botsMap[ag.id] = {
          enabled: botCfg.enabled,
          mode: botCfg.mode,
          styleOverride: botCfg.styleOverride,
          proactiveCallMode: botCfg.proactiveCallMode,
          quietHours: botCfg.quietHours,
          customHint: botCfg.customHint,
          maxDailyMessages: botCfg.maxDailyMessages,
          cooldownMinutes: botCfg.cooldownMinutes,
          topics: botCfg.topics,
          updatedAtMs: botCfg.updatedAtMs,
        };
      }
      const persona = inferPersonaArchetype(ag, botCfg?.styleOverride !== 'auto' ? botCfg?.styleOverride : undefined);
      const effectiveMode =
        !defaults.enabled ? 'off' : !botCfg || botCfg.mode === 'inherit' ? defaults.mode : botCfg.mode;
      const effectiveProactiveCallEnabled = ag.isGroup
        ? false
        : botCfg?.proactiveCallMode === 'on'
          ? true
          : botCfg?.proactiveCallMode === 'off'
            ? false
            : Boolean(defaults.proactiveCallEnabled);
      const effectiveMaxDaily = botCfg ? botCfg.maxDailyMessages : defaults.maxDailyPerBot;
      const qhEnabled =
        botCfg?.quietHours.mode === 'off'
          ? false
          : botCfg?.quietHours.mode === 'custom'
            ? true
            : defaults.quietHours.enabled;
      const qhStart =
        botCfg?.quietHours.mode === 'custom' && botCfg.quietHours.start
          ? botCfg.quietHours.start
          : defaults.quietHours.start;
      const qhEnd =
        botCfg?.quietHours.mode === 'custom' && botCfg.quietHours.end
          ? botCfg.quietHours.end
          : defaults.quietHours.end;
      const inQuietHours = qhEnabled ? isWithinQuietHours(qhStart, qhEnd) : false;

      const sentTimes = sentByAgent.get(ag.id);
      const dailySentCount = sentTimes ? sentTimes.filter((t) => t >= startOfTodayMs).length : 0;
      const unansweredCount =
        sentTimes && sentTimes.length > 0
          ? (() => {
              const lastUserAtMs = lastUserInteractionByAgent.get(ag.id) ?? 0;
              return sentTimes.filter((t) => t > lastUserAtMs).length;
            })()
          : 0;
      const backedOff = unansweredCount >= defaults.backoffAfterUnanswered;

      return {
        agentId: ag.id,
        name: ag.name,
        persona,
        effective: {
          mode: effectiveMode,
          proactiveCallEnabled: effectiveProactiveCallEnabled,
          maxDaily: effectiveMaxDaily,
          quietHours: { enabled: qhEnabled, start: qhStart, end: qhEnd },
        },
        state: {
          dailySentCount,
          unansweredCount,
          inQuietHours,
          backedOff,
        },
      };
    });

    sendJson(res, 200, {
      ok: true,
      settings: { defaults, bots: botsMap },
      bots: botsList,
    });
    return true;
  }

  if (pathname === '/local/proactive/history' && method === 'GET') {
    const agentFilter = url.searchParams.get('agentId') ?? '';
    const limit = Math.min(100, Number(url.searchParams.get('limit') ?? '25') || 25);
    const items = deps.db
      .getJsonScope<Record<string, unknown>[]>(`proactive_history:${auth.user.id}`, [])
      .filter((it) => !agentFilter || it.agentId === agentFilter)
      .slice(0, limit);
    sendJson(res, 200, { ok: true, items });
    return true;
  }

  const proMatch = /^\/local\/proactive\/([^/]+)\/trigger$/.exec(pathname);
  if (proMatch && method === 'POST') {
    const agentId = decodeURIComponent(proMatch[1]!);
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const botCfg = readProactiveBotRow(deps.db, agentId, { includeDegradation: false });
    const persona = inferPersonaArchetype(rec, botCfg?.styleOverride !== 'auto' ? botCfg?.styleOverride : undefined);
    const resolvedHint =
      (typeof body.promptHint === 'string' && body.promptHint.trim()) ||
      (typeof body.hint === 'string' && body.hint.trim()) ||
      (typeof body.prompt === 'string' && body.prompt.trim()) ||
      (botCfg?.customHint && botCfg.customHint.trim()) ||
      `Check-in from ${rec.name}`;
    const decision: 'sent' | 'silent' | 'superseded' =
      rec.isRunning ? 'superseded' : body.dryRun === true ? 'silent' : 'sent';
    const atMs = Date.now();
    const histKey = `proactive_history:${auth.user.id}`;
    const curHist = deps.db.getJsonScope<Record<string, unknown>[]>(histKey, []);
    curHist.unshift({
      agentId,
      botName: rec.name,
      trigger: 'manual',
      archetype: persona.archetype,
      decision,
      preview: resolvedHint,
      manualTest: true,
      atMs,
    });
    deps.db.setJsonScope(histKey, curHist.slice(0, 100));
    if (decision === 'sent') {
      deps.rpc.internalLocalApplicationRpc(
        'rokbot.proactive.trigger',
        { agentId, promptHint: resolvedHint },
        auth,
      );
    }
    sendJson(res, 200, { ok: true, triggered: decision === 'sent', decision, preview: resolvedHint, archetype: persona.archetype, atMs });
    return true;
  }

  /* ---------------------- 73-75. Speedtest ---------------------- */
  if (pathname === '/local/speedtest/ping' && method === 'GET') {
    sendJson(res, 200, { ok: true, at: Date.now() });
    return true;
  }

  if (pathname === '/local/speedtest/download' && method === 'GET') {
    const bytes = Math.max(0, Math.min(16 * 1024 * 1024, Number(url.searchParams.get('bytes') ?? '65536') || 65536));
    const buf = buildSpeedtestPayload(bytes);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'x-rokbot-speedtest-bytes': String(buf.length),
    });
    res.end(buf);
    return true;
  }

  if (pathname === '/local/speedtest/upload' && method === 'POST') {
    const start = Date.now();
    const buf = await readBody(req, 32 * 1024 * 1024);
    sendJson(res, 200, { bytes: buf.length, ms: Math.max(1, Date.now() - start) });
    return true;
  }

  /* ---------------------- 76-82. Updates, Migrate, Agents, Skills, Automations, Connectors, RPC bridges ---------------------- */
  if (pathname === '/local/updates/config' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    sendJson(res, 200, {
      ok: true,
      canEdit: auth.user.role === 'admin',
      config: deps.updates.getConfig(),
      status: deps.updates.getStatus(),
    });
    return true;
  }

  if (pathname === '/local/updates/config' && (method === 'PUT' || method === 'POST')) {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to modify update configuration');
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

  if (pathname === '/local/updates/sync' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to sync updates');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const notify = body.notify === true;
    const platforms = Array.isArray(body.platforms)
      ? body.platforms.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
      : undefined;
    const result = await deps.updates.syncNow({ notify, platforms });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (pathname === '/local/updates/notify' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to push update notifications');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const platform = typeof body.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'all';
    const force = body.force !== false;
    const rawAccept = req.headers['accept-language'];
    const fallbackLocale =
      typeof body.locale === 'string' && body.locale.trim()
        ? body.locale.trim()
        : parseAcceptLanguageHeader(Array.isArray(rawAccept) ? rawAccept.join(',') : rawAccept);
    const result = await deps.updates.broadcastUpdateNotification(platform, undefined, { force, fallbackLocale });
    sendJson(res, 200, { ok: true, ...result, status: deps.updates.getStatus() });
    return true;
  }

  if (pathname === '/local/updates/fetch' && (method === 'GET' || method === 'HEAD')) {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to proxy update downloads');
    const targetUrl = url.searchParams.get('url') ?? '';
    await deps.updates.proxyDownload(req, res, targetUrl);
    return true;
  }

  const updateManifestMatch = /^\/local\/updates\/([a-z0-9_-]+)\.json$/i.exec(pathname);
  if (updateManifestMatch && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    const platform = updateManifestMatch[1]!;
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.has('t');
    const track = url.searchParams.get('track') ?? undefined;
    const fetched = await deps.updates.getManifest(platform, { refresh, track });
    sendJson(res, 200, fetched.stale ? { ...fetched.manifest, stale: true } : fetched.manifest, {
      'Cache-Control': 'no-store',
    });
    return true;
  }

  if (pathname === '/local/updates/apply-web' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to update Web UI');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const track = typeof body.track === 'string' && body.track.trim() ? body.track.trim() : undefined;
    const result = await deps.updates.applyWebUpdate({ refresh: true, track });
    deps.bus.publish('web-updated', { version: result.version, previousVersion: result.previousVersion, appliedAt: result.appliedAt });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/local/updates/overview' && method === 'GET') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to view remote update center');
    if (url.searchParams.get('refresh') === '1') {
      await deps.updates.syncNow({ notify: false }).catch(() => undefined);
    }
    const overview = deps.updates.getAdminOverview({
      hostVersion: HOST_VERSION,
      computers: deps.cuaRelay.listComputers(auth.user.id, 'admin'),
    });
    sendJson(res, 200, { ok: true, canEdit: true, ...overview });
    return true;
  }

  if (pathname === '/local/updates/apply-host' && method === 'POST') {
    if (!deps.updates) throw new HttpError(503, 'updates service unavailable');
    if (auth.user.role !== 'admin') throw forbidden('admin role required to update Host');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const track = typeof body.track === 'string' && body.track.trim() ? body.track.trim() : undefined;
    const result = await deps.updates.applyHostUpdate({ refresh: true, track });
    sendJson(res, 200, result);
    return true;
  }

  const computerUpdateApplyMatch = /^\/local\/updates\/computers\/([^/]+)\/apply$/.exec(pathname);
  if (computerUpdateApplyMatch && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required to remotely update desktop computers');
    const compId = decodeURIComponent(computerUpdateApplyMatch[1]!);
    const existingComp = deps.cuaRelay.getComputer(compId);
    if (!existingComp) throw notFound(`computer not found: ${compId}`);
    if (existingComp.userId && existingComp.userId !== auth.user.id) {
      throw forbidden('access denied to computer');
    }
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const targetVersion = typeof body.targetVersion === 'string' ? body.targetVersion.trim() : undefined;
    const autoRestart = body.autoRestart !== false;
    const { command, computer } = deps.cuaRelay.queueComputerUpdateCommand(compId, {
      requestedBy: auth.user.id,
      targetVersion,
      autoRestart,
      caller: { userId: auth.user.id, role: auth.user.role },
    });
    deps.bus.publish('desktop-update-command', {
      commandId: command.commandId,
      computerId: compId,
      targetVersion: command.targetVersion,
      autoRestart: command.autoRestart,
      requestedAtMs: command.requestedAtMs,
    });
    deps.bus.publish('desktop-update-status', {
      computerId: compId,
      state: computer.updateState,
      progress: computer.updateProgress,
      appVersion: computer.appVersion,
      latestVersion: computer.latestVersion,
      error: computer.updateError,
    });
    sendJson(res, 200, { ok: true, command, computer });
    return true;
  }

  const computerUpdatePendingMatch = /^\/local\/updates\/computers\/([^/]+)\/pending$/.exec(pathname);
  if (computerUpdatePendingMatch && method === 'GET') {
    const compId = decodeURIComponent(computerUpdatePendingMatch[1]!);
    const comp = deps.cuaRelay.getComputer(compId);
    if (!comp) throw notFound(`computer not found: ${compId}`);
    if (!comp.userId || comp.userId !== auth.user.id) {
      if (auth.user.role !== 'admin' || (comp.userId && comp.userId !== auth.user.id)) {
        throw forbidden('access denied to computer');
      }
    }
    const command = deps.cuaRelay.getPendingComputerUpdateCommand(compId, { markDispatched: true });
    sendJson(res, 200, { ok: true, command });
    return true;
  }

  const computerUpdateStatusMatch = /^\/local\/updates\/computers\/([^/]+)\/status$/.exec(pathname);
  if (computerUpdateStatusMatch && method === 'POST') {
    const compId = decodeURIComponent(computerUpdateStatusMatch[1]!);
    const existingComp = deps.cuaRelay.getComputer(compId);
    if (!existingComp) throw notFound(`computer not found: ${compId}`);
    if (!existingComp.userId || existingComp.userId !== auth.user.id) {
      if (auth.user.role !== 'admin' || (existingComp.userId && existingComp.userId !== auth.user.id)) {
        throw forbidden('access denied to computer');
      }
    }
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const computer = deps.cuaRelay.recordComputerUpdateStatus(compId, {
      state: typeof body.state === 'string' ? body.state : undefined,
      progress: typeof body.progress === 'number' ? body.progress : undefined,
      appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
      latestVersion: typeof body.latestVersion === 'string' ? body.latestVersion : undefined,
      error: body.error === null ? null : typeof body.error === 'string' ? body.error : undefined,
      commandId: typeof body.commandId === 'string' ? body.commandId : undefined,
    });
    deps.bus.publish(
      'desktop-update-status',
      {
        computerId: compId,
        state: computer.updateState,
        progress: computer.updateProgress,
        appVersion: computer.appVersion,
        latestVersion: computer.latestVersion,
        error: computer.updateError,
      },
      existingComp.userId ? { ownerUserId: String(existingComp.userId) } : undefined,
    );
    sendJson(res, 200, { ok: true, computer });
    return true;
  }

  if (pathname.startsWith('/local/updates/')) {
    throw notFound('no update manifest published');
  }

  if (pathname === '/local/migrate' && method === 'GET') {
    const tokens = deps.db.getJsonScope<unknown[]>(`migrate_tokens:${auth.user.id}`, []);
    const packages = deps.db.getJsonScope<unknown[]>(`migrate_packages:${auth.user.id}`, []);
    sendJson(res, 200, { ok: true, tokens, packages });
    return true;
  }

  if (pathname === '/local/migrate/tokens' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const tokenScope = `migrate_tokens:${auth.user.id}`;
    const rawTokens = deps.db.getJsonScope<Record<string, unknown>[]>(tokenScope, []);
    const now = Date.now();
    const activeTokens = rawTokens.filter((t) => !isMigrationTokenDead(t, now));
    if (activeTokens.length >= MAX_ACTIVE_MIGRATE_TOKENS) {
      if (activeTokens.length !== rawTokens.length) {
        deps.db.setJsonScope(tokenScope, activeTokens);
      }
      throw new HttpError(
        429,
        `maximum active migration tokens (${MAX_ACTIVE_MIGRATE_TOKENS}) reached; revoke unused tokens first`,
      );
    }
    const id = `mig-${newToken()}`;
    const scope = typeof body.scope === 'string' ? body.scope : 'single';
    const prompt = `Export your ${scope} RokBot memory, skills, and routines to ${origin}/local/migrate/upload/${id}`;
    const tokenObj = {
      id,
      label: typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Migration URL',
      scope,
      active: true,
      uploads: 0,
      createdAt: now,
      expiresAt: now + 24 * 3600_000,
      revokedAt: null,
      prompt,
    };
    activeTokens.unshift(tokenObj);
    deps.db.setJsonScope(tokenScope, activeTokens);
    sendJson(res, 201, { ok: true, token: tokenObj, prompt });
    return true;
  }

  if (pathname === '/local/migrate/prompt' && method === 'GET') {
    const scope = url.searchParams.get('scope') ?? 'single';
    const tokenId = url.searchParams.get('tokenId') ?? 'manual';
    sendJson(res, 200, {
      ok: true,
      prompt: `Export your ${scope} RokBot profile, memories, skills, and routines to ${origin}/local/migrate/upload/${tokenId}`,
    });
    return true;
  }

  const migTokDel = /^\/local\/migrate\/tokens\/([^/]+)$/.exec(pathname);
  if (migTokDel && method === 'DELETE') {
    const tid = decodeURIComponent(migTokDel[1]!);
    const now = Date.now();
    const tokenScope = `migrate_tokens:${auth.user.id}`;
    const tokens = deps.db.getJsonScope<Record<string, unknown>[]>(tokenScope, []);
    const next = tokens
      .filter((t) => t.id === tid || !isMigrationTokenDead(t, now))
      .map((t) => (t.id === tid ? { ...t, active: false, revokedAt: now } : t));
    deps.db.setJsonScope(tokenScope, next);
    sendJson(res, 200, { ok: true });
    return true;
  }

  const migUploadMatch = /^\/local\/migrate\/upload\/([^/]+)$/.exec(pathname);
  if (migUploadMatch && method === 'POST') {
    const ip = req.socket?.remoteAddress || 'unknown';
    migrateUploadLimiter.consumeOrThrow(`mig-up:${auth.user.id}:${ip}`, 10, 60_000, 'migration upload rate limit exceeded');
    const tokenId = decodeURIComponent(migUploadMatch[1]!);
    const now = Date.now();
    const tokenScope = `migrate_tokens:${auth.user.id}`;
    const tokens = deps.db.getJsonScope<Record<string, unknown>[]>(tokenScope, []);
    const tok = tokens.find((t) => t.id === tokenId);
    if (!tok || isMigrationTokenDead(tok, now)) {
      const pruned = tokens.filter((t) => !isMigrationTokenDead(t, now));
      if (pruned.length !== tokens.length) {
        deps.db.setJsonScope(tokenScope, pruned);
      }
      throw notFound('invalid or expired migration token');
    }
    const packagesScope = `migrate_packages:${auth.user.id}`;
    const rawPackages = deps.db.getJsonScope<ParsedMigrationPackage[]>(packagesScope, []);
    const existingPackages = rawPackages.filter((p) => !isMigrationPackageExpired(p, now));
    if (existingPackages.length !== rawPackages.length) {
      deps.db.setJsonScope(packagesScope, existingPackages);
    }
    if (existingPackages.length >= MAX_MIGRATION_PACKAGES) {
      throw badRequest(`maximum stored migration packages (${MAX_MIGRATION_PACKAGES}) reached; delete old packages first`);
    }
    const existingBytes = getMigrateScopeByteLength(deps.db, packagesScope, existingPackages);
    if (existingBytes >= MAX_MIGRATION_TOTAL_BYTES) {
      throw new HttpError(413, 'migration storage byte quota exceeded');
    }
    const declaredContentLength = Number(req.headers['content-length'] ?? '0');
    if (
      Number.isFinite(declaredContentLength) &&
      declaredContentLength > 0 &&
      declaredContentLength <= MAX_MIGRATION_UPLOAD_BYTES &&
      existingBytes + declaredContentLength > MAX_MIGRATION_TOTAL_BYTES
    ) {
      throw new HttpError(413, 'migration storage byte quota exceeded');
    }
    const rawBuf = await readBody(req, MAX_MIGRATION_UPLOAD_BYTES);
    const pkg = parseMigrationPayload(
      rawBuf,
      String(req.headers['content-type'] ?? ''),
      tokenId,
      String(tok.scope ?? 'single'),
      String(tok.label ?? 'Uploaded Migration Package'),
    );
    const pkgBytes = Buffer.byteLength(JSON.stringify(pkg), 'utf8');

    // Re-read after async readBody so concurrent uploads cannot bypass count or byte quotas.
    const latestNow = Date.now();
    const latestRawPackages = deps.db.getJsonScope<ParsedMigrationPackage[]>(packagesScope, []);
    const latestPackages = latestRawPackages.filter((p) => !isMigrationPackageExpired(p, latestNow));
    if (latestPackages.length >= MAX_MIGRATION_PACKAGES) {
      throw badRequest(`maximum stored migration packages (${MAX_MIGRATION_PACKAGES}) reached; delete old packages first`);
    }
    const latestBytes =
      latestPackages.length === latestRawPackages.length
        ? getMigrateScopeByteLength(deps.db, packagesScope, latestPackages)
        : Buffer.byteLength(JSON.stringify(latestPackages), 'utf8');
    if (latestBytes + pkgBytes > MAX_MIGRATION_TOTAL_BYTES) {
      throw new HttpError(413, 'migration storage byte quota exceeded');
    }

    const packages = [pkg, ...latestPackages].slice(0, MAX_MIGRATION_PACKAGES);
    deps.db.setJsonScope(packagesScope, packages);
    const latestTokens = deps.db.getJsonScope<Record<string, unknown>[]>(tokenScope, []);
    deps.db.setJsonScope(
      tokenScope,
      latestTokens
        .filter((t) => !isMigrationTokenDead(t, latestNow))
        .map((t) => (t.id === tokenId ? { ...t, uploads: Number(t.uploads ?? 0) + 1 } : t)),
    );
    sendJson(res, 201, { ok: true, package: pkg });
    return true;
  }

  const migPkgMatch = /^\/local\/migrate\/packages\/([^/]+)(\/import)?$/.exec(pathname);
  if (migPkgMatch) {
    const pkgId = decodeURIComponent(migPkgMatch[1]!);
    const packages = deps.db.getJsonScope<ParsedMigrationPackage[]>(`migrate_packages:${auth.user.id}`, []);
    const pkg = packages.find((p) => p.id === pkgId);
    if (!pkg) throw notFound(`migration package not found: ${pkgId}`);
    if (migPkgMatch[2] === '/import' && method === 'POST') {
      const body = (await readJson(req, 256 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const result = executeMigrationImport(deps.db, auth.user.id, pkg, {
        mergeUserMemory: body.mergeUserMemory !== false,
        selectedBotKeys: Array.isArray(body.selectedBotKeys) ? body.selectedBotKeys.map(String) : undefined,
        scheduler: deps.scheduler,
      });
      deps.bus.publishAgentsSnapshot(auth.user.id);
      sendJson(res, 200, { ok: true, id: pkgId, ...result, secrets: [] });
      return true;
    }
    if (method === 'GET') {
      sendJson(res, 200, pkg);
      return true;
    }
    if (method === 'DELETE') {
      deps.db.setJsonScope(`migrate_packages:${auth.user.id}`, packages.filter((p) => p.id !== pkgId));
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  return false;
}
