import type { HostDatabase } from '../../storage/db.js';
import { safeJsonParse } from '../../storage/db-helpers.js';
import { buildUsageReport } from '../../storage/usage.js';
import { uuid } from '../../util/ids.js';
import { listDiagnosticAlerts } from './alerts.js';
import { getPluginAndConnectorHealth } from './health-errors.js';
import { compareProductionBenchRuns, listProductionBenchRuns } from './production-bench.js';
import { compareTurnDiagnosticsVersions, queryTurnDiagnostics } from './turn-telemetry.js';

export type DiagnosticReportType =
  | 'periodic_daily'
  | 'periodic_weekly'
  | 'version_comparison'
  | 'on_demand';

export interface DiagnosticReportRecord {
  id: string;
  reportType: DiagnosticReportType;
  periodKey: string;
  hostVersion: string;
  baselineVersion: string | null;
  agentId: string | null;
  userId: string | null;
  scenario: string | null;
  summary: Record<string, unknown>;
  reportMd: string;
  outboundPolicy: 'disabled_by_default' | 'explicit_opt_in';
  outboundDispatched: boolean;
  createdAtMs: number;
}

function hasReportsTable(db: HostDatabase): boolean {
  try {
    return Boolean(
      db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_reports'").get(),
    );
  } catch {
    return false;
  }
}

function persistDiagnosticReport(
  db: HostDatabase,
  rec: Omit<DiagnosticReportRecord, 'id'>,
): DiagnosticReportRecord {
  const id = `drep-${uuid().slice(0, 12)}`;
  if (hasReportsTable(db)) {
    db.db
      .prepare(
        `INSERT INTO diagnostic_reports (
          id, report_type, period_key, host_version, baseline_version,
          agent_id, user_id, scenario, summary_json, report_md,
          outbound_policy, outbound_dispatched, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        rec.reportType,
        rec.periodKey,
        rec.hostVersion,
        rec.baselineVersion,
        rec.agentId,
        rec.userId,
        rec.scenario,
        JSON.stringify(rec.summary),
        rec.reportMd,
        rec.outboundPolicy,
        rec.outboundDispatched ? 1 : 0,
        rec.createdAtMs,
      );
  }
  return { id, ...rec };
}

export function computeDailyPeriodKey(nowMs: number, timeZone = 'UTC'): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback to UTC
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function computeIsoWeekKey(nowMs: number, timeZone = 'UTC'): string {
  const daily = computeDailyPeriodKey(nowMs, timeZone);
  const [y, m, d] = daily.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Generates a periodic (daily/weekly/on-demand) diagnostic performance report.
 * Outbound delivery is STRICTLY OFF by default (`outboundDispatched: false`).
 */
export function generatePeriodicDiagnosticReport(
  db: HostDatabase,
  params: {
    reportType?: 'periodic_daily' | 'periodic_weekly' | 'on_demand';
    hostVersion: string;
    agentId?: string;
    userId?: string;
    scenario?: string | null;
    allowedScenarios?: readonly string[] | null;
    timeZone?: string;
    outboundEnabled?: boolean;
    nowMs?: number;
  },
): DiagnosticReportRecord {
  const nowMs = params.nowMs ?? Date.now();
  const reportType = params.reportType ?? 'periodic_daily';
  const days = reportType === 'periodic_weekly' ? 7 : 1;
  const sinceMs = nowMs - days * 86_400_000;
  const tz = params.timeZone || 'UTC';
  const periodKey =
    reportType === 'periodic_weekly'
      ? computeIsoWeekKey(nowMs, tz)
      : computeDailyPeriodKey(nowMs, tz);

  const usage = buildUsageReport(
    db,
    params.userId ?? 'system-admin',
    params.userId ? 'member' : 'admin',
    {
      timeZone: tz,
      range: days === 7 ? '7d' : 'today',
      scope: params.userId ? 'self' : 'all',
      filters: {
        ...(params.agentId ? { agent: params.agentId } : {}),
        ...(params.userId ? { user: params.userId } : {}),
        ...(params.scenario ? { scenario: params.scenario } : {}),
      },
      allowedScenarios: params.allowedScenarios,
      offset: 0,
      limit: 0,
    },
  );

  const turnPerf = queryTurnDiagnostics(db, {
    agentId: params.agentId,
    userId: params.userId,
    scenario: params.scenario,
    allowedScenarios: params.allowedScenarios,
    sinceMs,
    limit: 0,
  });

  const health = getPluginAndConnectorHealth(db, {
    userId: params.userId,
    role: params.userId ? 'member' : 'admin',
    agentId: params.agentId,
    scenario: params.scenario,
    allowedScenarios: params.allowedScenarios,
    sinceMs,
  });

  const alerts = listDiagnosticAlerts(db, {
    agentId: params.agentId,
    userId: params.userId,
    scenario: params.scenario,
    limit: 25,
  });

  const summary = {
    periodDays: days,
    usageTotals: usage.totals,
    turnTelemetry: {
      totalSteps: turnPerf.totalSteps,
      turnCount: turnPerf.turnCount,
      firstEventP50Ms: turnPerf.firstEvent.p50Ms,
      firstEventP95Ms: turnPerf.firstEvent.p95Ms,
      firstVisibleTextP50Ms: turnPerf.firstVisibleText.p50Ms,
      ttftP50Ms: turnPerf.ttft.p50Ms,
      ttftP95Ms: turnPerf.ttft.p95Ms,
      cacheCoverage: turnPerf.cache.readCoverage,
      cacheReadCoverage: turnPerf.cache.readCoverage,
      cacheWriteCoverage: turnPerf.cache.writeCoverage,
      cacheReadReportedCount: turnPerf.cache.readReportedCount,
      cacheWriteReportedCount: turnPerf.cache.writeReportedCount,
      cacheHitRateSampleCount: turnPerf.cache.hitRateSampleCount,
      cacheTotalReadTokens: turnPerf.cache.totalCacheReadTokens,
      cacheTotalWriteTokens: turnPerf.cache.totalCacheWriteTokens,
      cacheAvgHitRate: turnPerf.cache.weightedHitRate,
    },
    pluginHealthSummary: health.summary,
    errorStratification: health.errorStratification,
    activeAlertsCount: alerts.filter((a) => a.status === 'firing').length,
    resolvedAlertsCount: alerts.filter((a) => a.status === 'resolved').length,
  };

  const mdLines = [
    `# RokBot Diagnostic Report (${reportType} · ${periodKey})`,
    `- Host Version: ${params.hostVersion}`,
    `- Outbound Policy: disabled_by_default (stored locally only)`,
    `- Requests: ${usage.totals.requests} · Total Tokens: ${usage.totals.total} · TTFT P50/P95: ${turnPerf.ttft.p50Ms ?? 'n/a'}ms / ${turnPerf.ttft.p95Ms ?? 'n/a'}ms`,
    `- Cache Hit Rate: ${turnPerf.cache.weightedHitRate !== null ? `${(turnPerf.cache.weightedHitRate * 100).toFixed(1)}%` : 'n/a'} (read coverage ${turnPerf.cache.readCoverage !== null ? `${Math.round(turnPerf.cache.readCoverage * 100)}%` : 'n/a'}, write coverage ${turnPerf.cache.writeCoverage !== null ? `${Math.round(turnPerf.cache.writeCoverage * 100)}%` : 'n/a'})`,
    `- Plugins/Connectors: healthy=${health.summary.healthy}, degraded=${health.summary.degraded}, unhealthy=${health.summary.unhealthy}`,
    `- Alerts: firing=${summary.activeAlertsCount}, resolved=${summary.resolvedAlertsCount}`,
  ];

  // Even if caller does not pass outboundEnabled=false, default is strictly NO outbound delivery.
  const outboundPolicy = params.outboundEnabled === true ? 'explicit_opt_in' : 'disabled_by_default';
  const outboundDispatched = false;

  return persistDiagnosticReport(db, {
    reportType,
    periodKey,
    hostVersion: params.hostVersion,
    baselineVersion: null,
    agentId: params.agentId ?? null,
    userId: params.userId ?? null,
    scenario: params.scenario ?? null,
    summary,
    reportMd: mdLines.join('\n'),
    outboundPolicy,
    outboundDispatched,
    createdAtMs: nowMs,
  });
}

export function generateVersionPerformanceReport(
  db: HostDatabase,
  params: {
    hostVersion: string;
    baselineVersion: string;
    scenario?: string;
    outboundEnabled?: boolean;
    nowMs?: number;
  },
): DiagnosticReportRecord {
  const nowMs = params.nowMs ?? Date.now();
  const baseRuns = listProductionBenchRuns(db, {
    hostVersion: params.baselineVersion,
    scenario: params.scenario,
    limit: 100,
  });
  const headRuns = listProductionBenchRuns(db, {
    hostVersion: params.hostVersion,
    scenario: params.scenario,
    limit: 100,
  });
  const benchComparisons = compareProductionBenchRuns(baseRuns, headRuns);
  const benchRegressions = benchComparisons.filter((c) => c.regression);
  const turnComparisons = compareTurnDiagnosticsVersions(db, {
    baselineVersion: params.baselineVersion,
    hostVersion: params.hostVersion,
    scenario: params.scenario,
  });
  const turnRegressions = turnComparisons.filter((c) => c.regression);

  const summary = {
    baselineVersion: params.baselineVersion,
    hostVersion: params.hostVersion,
    comparedCells: benchComparisons.length + turnComparisons.length,
    benchComparedCells: benchComparisons.length,
    turnComparedCells: turnComparisons.length,
    regressionsCount: benchRegressions.length + turnRegressions.length,
    comparisons: benchComparisons,
    turnComparisons,
  };

  const mdLines = [
    `# Version Performance Report (${params.baselineVersion} -> ${params.hostVersion})`,
    `- Outbound Policy: disabled_by_default (stored locally only)`,
    `- Compared Bench Cells: ${benchComparisons.length}`,
    `- Compared Live Turn Cells: ${turnComparisons.length}`,
    `- Regressions Detected: ${summary.regressionsCount}`,
    ...benchComparisons.map(
      (c) =>
        `  - [bench] ${c.scenarioId} (${c.contextTier}): TTFT P50 ${c.base.ttftP50Ms ?? 'n/a'}ms -> ${c.candidate.ttftP50Ms ?? 'n/a'}ms${c.regression ? ' [REGRESSION]' : ''}`,
    ),
    ...turnComparisons.map(
      (c) =>
        `  - [live] ${c.scenario} (${c.model}): TTFT P50 ${c.base.ttftP50Ms ?? 'n/a'}ms -> ${c.candidate.ttftP50Ms ?? 'n/a'}ms, Err ${c.base.errorRate ?? 'n/a'} -> ${c.candidate.errorRate ?? 'n/a'}${c.regression ? ' [REGRESSION]' : ''}`,
    ),
  ];

  return persistDiagnosticReport(db, {
    reportType: 'version_comparison',
    periodKey: `${params.baselineVersion}->${params.hostVersion}`,
    hostVersion: params.hostVersion,
    baselineVersion: params.baselineVersion,
    agentId: null,
    userId: null,
    scenario: params.scenario ?? null,
    summary,
    reportMd: mdLines.join('\n'),
    outboundPolicy: params.outboundEnabled === true ? 'explicit_opt_in' : 'disabled_by_default',
    outboundDispatched: false,
    createdAtMs: nowMs,
  });
}

export function listDiagnosticReports(
  db: HostDatabase,
  opts?: {
    agentId?: string;
    userId?: string;
    reportType?: DiagnosticReportType;
    includeGlobal?: boolean;
    limit?: number;
  },
): DiagnosticReportRecord[] {
  if (!hasReportsTable(db)) return [];
  const clauses: string[] = [];
  const bind: unknown[] = [];
  const includeGlobal = opts?.includeGlobal === true;
  if (opts?.agentId) {
    clauses.push(includeGlobal ? '(agent_id = ? OR agent_id IS NULL)' : 'agent_id = ?');
    bind.push(opts.agentId);
  }
  if (opts?.userId) {
    clauses.push(includeGlobal ? '(user_id = ? OR user_id IS NULL)' : 'user_id = ?');
    bind.push(opts.userId);
  }
  if (opts?.reportType) {
    clauses.push('report_type = ?');
    bind.push(opts.reportType);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)));
  const rows = db.db
    .prepare(`SELECT * FROM diagnostic_reports ${where} ORDER BY created_at_ms DESC LIMIT ?`)
    .all(...bind, limit) as Record<string, unknown>[];

  return rows.map((r) => ({
    id: String(r.id),
    reportType: String(r.report_type) as DiagnosticReportType,
    periodKey: String(r.period_key),
    hostVersion: String(r.host_version),
    baselineVersion: r.baseline_version ? String(r.baseline_version) : null,
    agentId: r.agent_id ? String(r.agent_id) : null,
    userId: r.user_id ? String(r.user_id) : null,
    scenario: r.scenario ? String(r.scenario) : null,
    summary: safeJsonParse<Record<string, unknown>>(String(r.summary_json ?? '{}'), {}),
    reportMd: String(r.report_md ?? ''),
    outboundPolicy: String(r.outbound_policy || 'disabled_by_default') as
      | 'disabled_by_default'
      | 'explicit_opt_in',
    outboundDispatched: Boolean(r.outbound_dispatched),
    createdAtMs: Number(r.created_at_ms),
  }));
}
