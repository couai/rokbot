import {
  DIAGNOSTIC_GRANT_PRESETS,
  DIAGNOSTIC_SCOPE_LIST,
  getLatestDiagnosticGrant,
  listDiagnosticGrants,
  revokeDiagnosticGrant,
  upsertDiagnosticGrant,
  type DiagnosticGrantPreset,
} from '../../../kernel/diagnostics/grants.js';
import { queryTurnDiagnostics } from '../../../kernel/diagnostics/turn-telemetry.js';
import {
  buildProductionBenchTrends,
  compareProductionBenchRuns,
  listProductionBenchRuns,
  runIsolatedProductionBench,
  saveProductionBenchRuns,
  type BenchContextTier,
} from '../../../kernel/diagnostics/production-bench.js';
import { listDiagnosticAlerts, runDiagnosticAlertSweep } from '../../../kernel/diagnostics/alerts.js';
import { getPluginAndConnectorHealth } from '../../../kernel/diagnostics/health-errors.js';
import {
  generatePeriodicDiagnosticReport,
  generateVersionPerformanceReport,
  listDiagnosticReports,
} from '../../../kernel/diagnostics/reports.js';
import { HOST_VERSION } from '../../rpc.js';
import { badRequest, forbidden, readJson, sendJson } from '../../../util/http.js';
import type { AdminRouteContext } from './context.js';

const DIAGNOSTIC_AUDIT_EVENT_TYPES = new Set([
  'diagnostic_grant_saved',
  'diagnostic_grant_cleared',
  'diagnostic_grant_revoked',
  'diagnostic_tool_invoked',
  'diagnostic_tool_denied',
]);

export async function handleAdminDiagnosticsGrantsRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  if (sub === '/diagnostics/grants' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const agentId = url.searchParams.get('agentId')?.trim() || undefined;
    const includeRevoked = url.searchParams.get('includeRevoked') !== '0';
    const grants = listDiagnosticGrants(deps.db, { agentId, includeRevoked });
    sendJson(res, 200, {
      ok: true,
      presets: Object.values(DIAGNOSTIC_GRANT_PRESETS),
      availableScopes: DIAGNOSTIC_SCOPE_LIST,
      grants,
    });
    return true;
  }

  if (sub === '/diagnostics/audit' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const limitRaw = Number(url.searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 100;
    const agentId = url.searchParams.get('agentId')?.trim() || '';
    const logs = deps.db
      .listSecurityAuditLogs(Math.min(500, limit * 2))
      .filter((entry) => DIAGNOSTIC_AUDIT_EVENT_TYPES.has(entry.eventType))
      .filter((entry) => !agentId || entry.targetId === agentId)
      .slice(0, limit);
    sendJson(res, 200, { ok: true, entries: logs });
    return true;
  }

  if (sub === '/diagnostics/turns' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const agentId = url.searchParams.get('agentId')?.trim() || undefined;
    const userId = url.searchParams.get('userId')?.trim() || undefined;
    const scenario = url.searchParams.get('scenario')?.trim() || undefined;
    const model = url.searchParams.get('model')?.trim() || undefined;
    const providerId = url.searchParams.get('providerId')?.trim() || undefined;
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
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    const result = queryTurnDiagnostics(deps.db, {
      agentId,
      userId,
      scenario,
      model,
      providerId,
      sinceMs,
      limit,
    });
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/diagnostics/bench' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const scenario = url.searchParams.get('scenario')?.trim() || undefined;
    const contextTier = url.searchParams.get('contextTier')?.trim() || undefined;
    const model = url.searchParams.get('model')?.trim() || undefined;
    const hostVersion = url.searchParams.get('hostVersion')?.trim() || undefined;
    const runs = listProductionBenchRuns(deps.db, {
      scenario,
      contextTier,
      model,
      hostVersion,
      limit: 120,
    });
    const baseVersion = url.searchParams.get('baseVersion')?.trim() || '';
    const headVersion = url.searchParams.get('headVersion')?.trim() || '';
    const versions = [...new Set(runs.map((r) => r.hostVersion))];
    const models = [...new Set(runs.map((r) => r.model))];
    let comparisons: ReturnType<typeof compareProductionBenchRuns> = [];
    if (baseVersion && headVersion) {
      comparisons = compareProductionBenchRuns(
        runs.filter((r) => r.hostVersion === baseVersion),
        runs.filter((r) => r.hostVersion === headVersion),
      );
    } else if (versions.length >= 2) {
      comparisons = compareProductionBenchRuns(
        runs.filter((r) => r.hostVersion === versions[1]),
        runs.filter((r) => r.hostVersion === versions[0]),
      );
    } else if (models.length >= 2) {
      comparisons = compareProductionBenchRuns(
        runs.filter((r) => r.model === models[1]),
        runs.filter((r) => r.model === models[0]),
      );
    }
    sendJson(res, 200, {
      ok: true,
      runs,
      trends: buildProductionBenchTrends(runs),
      comparisons,
      versions,
      models,
    });
    return true;
  }

  if (sub === '/diagnostics/bench/run' && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const scenarios = Array.isArray(body.scenarios)
      ? body.scenarios.filter((s): s is string => typeof s === 'string')
      : undefined;
    const contexts = Array.isArray(body.contexts)
      ? body.contexts.filter((c): c is BenchContextTier => c === 'short' || c === 'medium' || c === 'long')
      : undefined;
    const models = Array.isArray(body.models)
      ? body.models
          .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          .map((m, idx) => ({ model: m.trim(), providerId: `prov-bench-${idx + 1}`, baseLatencyMs: 65 + idx * 45 }))
      : undefined;
    const hostVersion =
      typeof body.hostVersion === 'string' && body.hostVersion.trim()
        ? body.hostVersion.trim()
        : HOST_VERSION;
    const runsPerCell =
      typeof body.runsPerCell === 'number' && Number.isFinite(body.runsPerCell)
        ? Math.max(1, Math.min(10, Math.floor(body.runsPerCell)))
        : 2;
    const generated = runIsolatedProductionBench({
      scenarios,
      contexts,
      models,
      hostVersion,
      runsPerCell,
    });
    saveProductionBenchRuns(deps.db, generated);
    sendJson(res, 200, {
      ok: true,
      saved: generated.length,
      runs: generated,
      trends: buildProductionBenchTrends(generated),
    });
    return true;
  }

  if (sub === '/diagnostics/health' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const health = getPluginAndConnectorHealth(deps.db, { role: 'admin' });
    const alerts = listDiagnosticAlerts(deps.db, { limit: 50 });
    sendJson(res, 200, { ok: true, ...health, alerts });
    return true;
  }

  if (sub === '/diagnostics/alerts' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const statusParam = url.searchParams.get('status');
    const status = statusParam === 'firing' || statusParam === 'resolved' ? statusParam : undefined;
    const alerts = listDiagnosticAlerts(deps.db, { status, limit: 100 });
    sendJson(res, 200, { ok: true, alerts });
    return true;
  }

  if (sub === '/diagnostics/alerts/evaluate' && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const outcomes = runDiagnosticAlertSweep(deps.db, {
      agentId: typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined,
      scenario: typeof body.scenario === 'string' && body.scenario.trim() ? body.scenario.trim() : undefined,
      minSamples: typeof body.minSamples === 'number' ? body.minSamples : undefined,
      cooldownMs: typeof body.cooldownMs === 'number' ? body.cooldownMs : undefined,
    });
    sendJson(res, 200, {
      ok: true,
      outcomes,
      alerts: listDiagnosticAlerts(deps.db, { limit: 50 }),
    });
    return true;
  }

  if (sub === '/diagnostics/reports' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const reports = listDiagnosticReports(deps.db, { limit: 30 });
    sendJson(res, 200, { ok: true, reports });
    return true;
  }

  if (sub === '/diagnostics/reports/generate' && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const reportType =
      body.reportType === 'periodic_weekly' || body.reportType === 'version_comparison' || body.reportType === 'on_demand'
        ? body.reportType
        : 'periodic_daily';
    const report =
      reportType === 'version_comparison'
        ? generateVersionPerformanceReport(deps.db, {
            hostVersion:
              typeof body.hostVersion === 'string' && body.hostVersion.trim() ? body.hostVersion.trim() : HOST_VERSION,
            baselineVersion:
              typeof body.baselineVersion === 'string' && body.baselineVersion.trim()
                ? body.baselineVersion.trim()
                : HOST_VERSION,
            scenario: typeof body.scenario === 'string' && body.scenario.trim() ? body.scenario.trim() : undefined,
            outboundEnabled: false,
          })
        : generatePeriodicDiagnosticReport(deps.db, {
            reportType,
            hostVersion: HOST_VERSION,
            agentId: typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined,
            scenario: typeof body.scenario === 'string' && body.scenario.trim() ? body.scenario.trim() : undefined,
            outboundEnabled: false,
          });
    sendJson(res, 200, { ok: true, report });
    return true;
  }

  if (sub === '/diagnostics/scheduler' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const scheduler = deps.kernel?.diagnosticScheduler;
    if (!scheduler) {
      sendJson(res, 200, { ok: true, available: false });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      available: true,
      running: scheduler.isRunning(),
      hostVersion: scheduler.getHostVersion(),
      config: scheduler.getConfig(),
      state: scheduler.getState(),
    });
    return true;
  }

  if (sub === '/diagnostics/scheduler' && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const scheduler = deps.kernel?.diagnosticScheduler;
    if (!scheduler) throw badRequest('diagnostic scheduler unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => {
      throw badRequest('invalid JSON payload');
    })) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw badRequest('scheduler config payload must be an object');
    }
    if (body.outboundEnabled === true) {
      throw badRequest('automatic diagnostic scheduler outbound delivery is disabled by default');
    }
    const boolFields = [
      'enabled',
      'alertSweepEnabled',
      'periodicDailyEnabled',
      'periodicWeeklyEnabled',
      'versionComparisonEnabled',
    ] as const;
    for (const bf of boolFields) {
      if (body[bf] !== undefined && typeof body[bf] !== 'boolean') {
        throw badRequest(`${bf} must be a boolean`);
      }
    }
    const numBounds: Record<string, [number, number]> = {
      tickIntervalMs: [100, 24 * 60 * 60_000],
      minRunIntervalMs: [0, 24 * 60 * 60_000],
      alertSweepMinIntervalMs: [0, 24 * 60 * 60_000],
      alertWindowMs: [60_000, 30 * 86_400_000],
      alertMinSamples: [1, 10_000],
      alertCooldownMs: [0, 7 * 86_400_000],
      maxScopesPerSweep: [1, 500],
      maxAlertsPerSweep: [1, 500],
      versionMinSamplesPerVersion: [1, 10_000],
      versionReportCooldownMs: [0, 30 * 86_400_000],
      cleanupIntervalMs: [1000, 7 * 86_400_000],
      reportRetentionDays: [1, 3650],
    };
    for (const [nf, [minV, maxV]] of Object.entries(numBounds)) {
      if (body[nf] !== undefined) {
        if (typeof body[nf] !== 'number' || !Number.isFinite(body[nf]) || body[nf] < minV || body[nf] > maxV) {
          throw badRequest(`${nf} must be a finite number between ${minV} and ${maxV}`);
        }
      }
    }
    if (body.timeZone !== undefined) {
      if (typeof body.timeZone !== 'string' || !body.timeZone.trim()) {
        throw badRequest('timeZone must be a non-empty string');
      }
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: body.timeZone.trim() }).format(new Date());
      } catch {
        throw badRequest(`invalid timeZone: ${body.timeZone}`);
      }
    }
    const config = scheduler.updateConfig(body as Parameters<typeof scheduler.updateConfig>[0]);
    sendJson(res, 200, {
      ok: true,
      running: scheduler.isRunning(),
      hostVersion: scheduler.getHostVersion(),
      config,
      state: scheduler.getState(),
    });
    return true;
  }

  if (sub === '/diagnostics/scheduler/tick' && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const scheduler = deps.kernel?.diagnosticScheduler;
    if (!scheduler) throw badRequest('diagnostic scheduler unavailable');
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = scheduler.tick(Date.now(), { force: body.force === true });
    sendJson(res, 200, {
      ok: true,
      tickResult: result,
      state: scheduler.getState(),
    });
    return true;
  }

  const grantMatch = /^\/agents\/([^/]+)\/diagnostic-grant$/.exec(sub);
  if (grantMatch) {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const agentId = decodeURIComponent(grantMatch[1]!);
    deps.auth.assertAgentAccess(auth, agentId);

    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        agentId,
        presets: Object.values(DIAGNOSTIC_GRANT_PRESETS),
        availableScopes: DIAGNOSTIC_SCOPE_LIST,
        grant: getLatestDiagnosticGrant(deps.db, agentId),
      });
      return true;
    }

    if (method === 'PUT' || method === 'POST' || method === 'PATCH') {
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const rawPreset = typeof body.preset === 'string' ? body.preset.trim() : 'usage_readonly';
      const validPreset: DiagnosticGrantPreset =
        rawPreset === 'none' ||
        rawPreset === 'usage_readonly' ||
        rawPreset === 'perf_readonly' ||
        rawPreset === 'full_readonly' ||
        rawPreset === 'custom'
          ? rawPreset
          : (() => {
              throw badRequest(`invalid diagnostic grant preset: ${rawPreset}`);
            })();

      const scopes = Array.isArray(body.scopes)
        ? body.scopes.filter((x): x is string => typeof x === 'string')
        : undefined;
      const allowedScenarios =
        body.allowedScenarios === null
          ? null
          : Array.isArray(body.allowedScenarios)
            ? body.allowedScenarios.filter((x): x is string => typeof x === 'string')
            : undefined;
      const expiresInSec =
        body.expiresInSec === null
          ? null
          : typeof body.expiresInSec === 'number'
            ? body.expiresInSec
            : undefined;
      const expiresAtMs =
        body.expiresAtMs === null
          ? null
          : typeof body.expiresAtMs === 'number'
            ? body.expiresAtMs
            : undefined;

      const grant = upsertDiagnosticGrant(deps.db, {
        agentId,
        grantedByUserId: auth.user.id,
        preset: validPreset,
        scopes,
        allowedScenarios,
        allowCrossScenario: Boolean(body.allowCrossScenario),
        expiresInSec,
        expiresAtMs,
        note: typeof body.note === 'string' ? body.note : undefined,
        remoteIp: req.socket.remoteAddress ?? null,
      });
      deps.kernel?.tools?.invalidateToolLookup?.(agentId);
      sendJson(res, 200, { ok: true, grant });
      return true;
    }
  }

  const revokeMatch = /^\/agents\/([^/]+)\/diagnostic-grant\/revoke$/.exec(sub);
  if (revokeMatch && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin role required');
    const agentId = decodeURIComponent(revokeMatch[1]!);
    deps.auth.assertAgentAccess(auth, agentId);
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const result = revokeDiagnosticGrant(deps.db, {
      agentId,
      revokedByUserId: auth.user.id,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      remoteIp: req.socket.remoteAddress ?? null,
    });
    deps.kernel?.tools?.invalidateToolLookup?.(agentId);
    sendJson(res, 200, { ok: true, revokedCount: result.revokedCount, grant: result.latest });
    return true;
  }

  return false;
}
