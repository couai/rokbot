import type { HostDatabase } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import { getPluginAndConnectorHealth } from './health-errors.js';
import { queryTurnDiagnostics } from './turn-telemetry.js';

export type DiagnosticAlertKind =
  | 'error_spike'
  | 'latency_spike'
  | 'plugin_unhealthy'
  | 'cache_drop';

export type DiagnosticAlertStatus = 'firing' | 'resolved';

export interface DiagnosticAlertRecord {
  id: string;
  dedupKey: string;
  kind: DiagnosticAlertKind;
  status: DiagnosticAlertStatus;
  severity: 'info' | 'warning' | 'critical';
  agentId: string | null;
  userId: string | null;
  scenario: string | null;
  sourceId: string | null;
  layer: string | null;
  sampleCount: number;
  occurrenceCount: number;
  latestValue: number | null;
  thresholdValue: number | null;
  cooldownUntilMs: number;
  summary: string;
  recoveryReason: string | null;
  firstTriggeredAtMs: number;
  lastObservedAtMs: number;
  resolvedAtMs: number | null;
}

function hasAlertsTable(db: HostDatabase): boolean {
  try {
    return Boolean(
      db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_alerts'").get(),
    );
  } catch {
    return false;
  }
}

function mapAlertRow(r: Record<string, unknown>): DiagnosticAlertRecord {
  return {
    id: String(r.id),
    dedupKey: String(r.dedup_key),
    kind: String(r.kind) as DiagnosticAlertKind,
    status: String(r.status) === 'resolved' ? 'resolved' : 'firing',
    severity:
      r.severity === 'critical' || r.severity === 'info' ? r.severity : 'warning',
    agentId: r.agent_id ? String(r.agent_id) : null,
    userId: r.user_id ? String(r.user_id) : null,
    scenario: r.scenario ? String(r.scenario) : null,
    sourceId: r.source_id ? String(r.source_id) : null,
    layer: r.layer ? String(r.layer) : null,
    sampleCount: Number(r.sample_count ?? 0),
    occurrenceCount: Number(r.occurrence_count ?? 1),
    latestValue:
      r.latest_value !== null && r.latest_value !== undefined ? Number(r.latest_value) : null,
    thresholdValue:
      r.threshold_value !== null && r.threshold_value !== undefined ? Number(r.threshold_value) : null,
    cooldownUntilMs: Number(r.cooldown_until_ms ?? 0),
    summary: String(r.summary ?? ''),
    recoveryReason: r.recovery_reason ? String(r.recovery_reason) : null,
    firstTriggeredAtMs: Number(r.first_triggered_at_ms),
    lastObservedAtMs: Number(r.last_observed_at_ms),
    resolvedAtMs:
      r.resolved_at_ms !== null && r.resolved_at_ms !== undefined ? Number(r.resolved_at_ms) : null,
  };
}

export interface AlertEvaluationSignal {
  dedupKey: string;
  kind: DiagnosticAlertKind;
  severity: 'info' | 'warning' | 'critical';
  agentId?: string | null;
  userId?: string | null;
  scenario?: string | null;
  sourceId?: string | null;
  layer?: string | null;
  sampleCount: number;
  minSamples?: number;
  metricValue: number | null;
  thresholdValue: number;
  /** Default: 'gte' (fire when metricValue >= thresholdValue); 'lte' for drop alerts like cache hit rate. */
  comparator?: 'gte' | 'lte';
  recoveryThresholdValue?: number;
  recoverySamples?: number;
  cooldownMs?: number;
  summary: string;
  nowMs?: number;
}

export type AlertEvaluationOutcome =
  | { action: 'suppressed_low_samples' | 'suppressed_missing_metric' | 'suppressed_cooldown' | 'healthy_noop' }
  | { action: 'fired' | 'merged_in_cooldown' | 'merged_refired' | 'resolved'; alert: DiagnosticAlertRecord };

/**
 * Evaluates a single anomaly signal with:
 * 1) Minimum sample gate (`minSamples`)
 * 2) Cooldown suppression (`cooldownMs`)
 * 3) Deduplication/merge on `dedupKey` (`occurrenceCount`++)
 * 4) Automatic recovery (`firing` -> `resolved`) once healthy again
 */
export function evaluateAndUpdateAlerts(
  db: HostDatabase,
  signal: AlertEvaluationSignal,
): AlertEvaluationOutcome {
  if (!hasAlertsTable(db)) return { action: 'healthy_noop' };
  const nowMs = signal.nowMs ?? Date.now();
  const minSamples = Math.max(1, Math.floor(signal.minSamples ?? 5));
  const recoverySamples = Math.max(1, Math.floor(signal.recoverySamples ?? minSamples));
  const cooldownMs = Math.max(0, Math.floor(signal.cooldownMs ?? 15 * 60_000));
  const comparator = signal.comparator ?? 'gte';

  if (signal.metricValue === null || !Number.isFinite(signal.metricValue)) {
    return { action: 'suppressed_missing_metric' };
  }

  const activeRow = db.db
    .prepare(
      `SELECT * FROM diagnostic_alerts
       WHERE dedup_key = ? AND status = 'firing'
       ORDER BY last_observed_at_ms DESC LIMIT 1`,
    )
    .get(signal.dedupKey) as Record<string, unknown> | undefined;

  const isBreach =
    comparator === 'gte'
      ? signal.metricValue >= signal.thresholdValue
      : signal.metricValue <= signal.thresholdValue;

  const recoveryThresh = signal.recoveryThresholdValue ?? signal.thresholdValue;
  const isRecovered =
    comparator === 'gte'
      ? signal.metricValue < recoveryThresh
      : signal.metricValue > recoveryThresh;

  if (isBreach) {
    if (signal.sampleCount < minSamples) {
      return { action: 'suppressed_low_samples' };
    }
    if (activeRow) {
      const existing = mapAlertRow(activeRow);
      const inCooldown = nowMs < existing.cooldownUntilMs;
      const nextCooldownUntil = inCooldown ? existing.cooldownUntilMs : nowMs + cooldownMs;
      db.db
        .prepare(
          `UPDATE diagnostic_alerts
           SET sample_count = ?, occurrence_count = occurrence_count + 1,
               latest_value = ?, threshold_value = ?, severity = ?, summary = ?,
               cooldown_until_ms = ?, last_observed_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          signal.sampleCount,
          signal.metricValue,
          signal.thresholdValue,
          signal.severity,
          signal.summary,
          nextCooldownUntil,
          nowMs,
          existing.id,
        );
      const updated = mapAlertRow(
        db.db.prepare('SELECT * FROM diagnostic_alerts WHERE id = ?').get(existing.id) as Record<string, unknown>,
      );
      return { action: inCooldown ? 'merged_in_cooldown' : 'merged_refired', alert: updated };
    }

    // Check recent resolved alert cooldown before firing a brand new alert
    const recentResolved = db.db
      .prepare(
        `SELECT * FROM diagnostic_alerts
         WHERE dedup_key = ? AND status = 'resolved'
         ORDER BY resolved_at_ms DESC LIMIT 1`,
      )
      .get(signal.dedupKey) as Record<string, unknown> | undefined;
    if (recentResolved) {
      const prev = mapAlertRow(recentResolved);
      if (nowMs < prev.cooldownUntilMs) {
        return { action: 'suppressed_cooldown' };
      }
    }

    const id = `dalert-${uuid().slice(0, 12)}`;
    const nextCooldownUntil = nowMs + cooldownMs;
    db.db
      .prepare(
        `INSERT INTO diagnostic_alerts (
          id, dedup_key, kind, status, severity, agent_id, user_id, scenario, source_id, layer,
          sample_count, occurrence_count, latest_value, threshold_value, cooldown_until_ms,
          summary, recovery_reason, first_triggered_at_ms, last_observed_at_ms, resolved_at_ms
        ) VALUES (?, ?, ?, 'firing', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        signal.dedupKey,
        signal.kind,
        signal.severity,
        signal.agentId ?? null,
        signal.userId ?? null,
        signal.scenario ?? null,
        signal.sourceId ?? null,
        signal.layer ?? null,
        signal.sampleCount,
        signal.metricValue,
        signal.thresholdValue,
        nextCooldownUntil,
        signal.summary,
        nowMs,
        nowMs,
      );
    const created = mapAlertRow(
      db.db.prepare('SELECT * FROM diagnostic_alerts WHERE id = ?').get(id) as Record<string, unknown>,
    );
    return { action: 'fired', alert: created };
  }

  if (activeRow && isRecovered && signal.sampleCount >= recoverySamples) {
    const existing = mapAlertRow(activeRow);
    const reason = `Metric recovered (${signal.metricValue} vs threshold ${recoveryThresh} across ${signal.sampleCount} samples)`;
    db.db
      .prepare(
        `UPDATE diagnostic_alerts
         SET status = 'resolved', sample_count = ?, latest_value = ?,
             recovery_reason = ?, last_observed_at_ms = ?, resolved_at_ms = ?
         WHERE id = ?`,
      )
      .run(signal.sampleCount, signal.metricValue, reason, nowMs, nowMs, existing.id);
    const resolved = mapAlertRow(
      db.db.prepare('SELECT * FROM diagnostic_alerts WHERE id = ?').get(existing.id) as Record<string, unknown>,
    );
    return { action: 'resolved', alert: resolved };
  }

  return { action: 'healthy_noop' };
}

export function runDiagnosticAlertSweep(
  db: HostDatabase,
  opts?: {
    agentId?: string;
    userId?: string;
    scenario?: string | null;
    windowMs?: number;
    minSamples?: number;
    cooldownMs?: number;
    nowMs?: number;
  },
) {
  const nowMs = opts?.nowMs ?? Date.now();
  const windowMs = opts?.windowMs ?? 60 * 60_000;
  const minSamples = opts?.minSamples ?? 5;
  const cooldownMs = opts?.cooldownMs ?? 15 * 60_000;
  const outcomes: AlertEvaluationOutcome[] = [];

  const turnDiag = queryTurnDiagnostics(db, {
    agentId: opts?.agentId,
    userId: opts?.userId,
    scenario: opts?.scenario,
    sinceMs: nowMs - windowMs,
    limit: 0,
  });
  const errRate =
    turnDiag.totalSteps > 0 ? turnDiag.errorSteps / turnDiag.totalSteps : null;
  outcomes.push(
    evaluateAndUpdateAlerts(db, {
      dedupKey: `error_spike:${opts?.agentId ?? 'host'}:${opts?.scenario ?? 'all'}`,
      kind: 'error_spike',
      severity: 'critical',
      agentId: opts?.agentId ?? null,
      userId: opts?.userId ?? null,
      scenario: opts?.scenario ?? null,
      sampleCount: turnDiag.totalSteps,
      minSamples,
      metricValue: errRate,
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.1,
      cooldownMs,
      summary: `Step error rate ${errRate !== null ? `${Math.round(errRate * 100)}%` : 'n/a'} (${turnDiag.errorSteps}/${turnDiag.totalSteps})`,
      nowMs,
    }),
  );

  outcomes.push(
    evaluateAndUpdateAlerts(db, {
      dedupKey: `latency_spike:${opts?.agentId ?? 'host'}:${opts?.scenario ?? 'all'}`,
      kind: 'latency_spike',
      severity: 'warning',
      agentId: opts?.agentId ?? null,
      userId: opts?.userId ?? null,
      scenario: opts?.scenario ?? null,
      sampleCount: turnDiag.ttft.recorded,
      minSamples,
      metricValue: turnDiag.ttft.p95Ms,
      thresholdValue: 5_000,
      recoveryThresholdValue: 3_500,
      cooldownMs,
      summary: `TTFT P95 ${turnDiag.ttft.p95Ms ?? 'n/a'}ms across ${turnDiag.ttft.recorded} samples`,
      nowMs,
    }),
  );

  outcomes.push(
    evaluateAndUpdateAlerts(db, {
      dedupKey: `cache_drop:${opts?.agentId ?? 'host'}:${opts?.scenario ?? 'all'}`,
      kind: 'cache_drop',
      severity: 'warning',
      agentId: opts?.agentId ?? null,
      userId: opts?.userId ?? null,
      scenario: opts?.scenario ?? null,
      sampleCount: turnDiag.cache.hitRateSampleCount,
      minSamples,
      metricValue: turnDiag.cache.avgHitRate,
      comparator: 'lte',
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.45,
      cooldownMs,
      summary: `Weighted cache read hit rate ${turnDiag.cache.avgHitRate !== null ? `${Math.round(turnDiag.cache.avgHitRate * 100)}%` : 'n/a'} across ${turnDiag.cache.hitRateSampleCount} read-reported samples`,
      nowMs,
    }),
  );

  const health = getPluginAndConnectorHealth(db, {
    userId: opts?.userId,
    role: opts?.userId ? 'member' : 'admin',
    agentId: opts?.agentId,
    scenario: opts?.scenario,
    sinceMs: nowMs - windowMs,
  });

  for (const item of health.items) {
    if (!item.enabled) continue;
    const pluginScopePrefix = opts?.userId ? `${opts.userId}:` : '';
    outcomes.push(
      evaluateAndUpdateAlerts(db, {
        dedupKey: `plugin_unhealthy:${pluginScopePrefix}${item.sourceKey}`,
        kind: 'plugin_unhealthy',
        severity: item.authErrorCalls > 0 ? 'critical' : 'warning',
        userId: opts?.userId ?? null,
        sourceId: item.sourceKey,
        layer: item.lastErrorLayer,
        sampleCount: item.totalCalls,
        minSamples,
        metricValue: item.errorRate,
        thresholdValue: 0.35,
        recoveryThresholdValue: 0.15,
        cooldownMs,
        summary: `${item.name} (${item.sourceType}) error rate ${item.errorRate !== null ? `${Math.round(item.errorRate * 100)}%` : 'n/a'} (${item.errorCalls}/${item.totalCalls})`,
        nowMs,
      }),
    );
  }

  return outcomes;
}

export function listDiagnosticAlerts(
  db: HostDatabase,
  opts?: {
    agentId?: string;
    userId?: string;
    scenario?: string | null;
    status?: DiagnosticAlertStatus;
    includeGlobal?: boolean;
    limit?: number;
  },
): DiagnosticAlertRecord[] {
  if (!hasAlertsTable(db)) return [];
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
  if (opts?.scenario) {
    clauses.push('(scenario = ? OR scenario IS NULL)');
    bind.push(opts.scenario);
  }
  if (opts?.status) {
    clauses.push('status = ?');
    bind.push(opts.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
  const rows = db.db
    .prepare(`SELECT * FROM diagnostic_alerts ${where} ORDER BY last_observed_at_ms DESC LIMIT ?`)
    .all(...bind, limit) as Record<string, unknown>[];
  return rows.map(mapAlertRow);
}
