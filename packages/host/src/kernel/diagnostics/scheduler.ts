import type { HostDatabase } from '../../storage/db.js';
import { safeJsonParse } from '../../storage/db-helpers.js';
import { resolveHostVersion } from '../../util/host-version.js';
import { runDiagnosticAlertSweep } from './alerts.js';
import {
  computeDailyPeriodKey,
  computeIsoWeekKey,
  generatePeriodicDiagnosticReport,
  generateVersionPerformanceReport,
  type DiagnosticReportRecord,
} from './reports.js';

const SCHEDULER_CONFIG_SCOPE = 'diagnostics.scheduler.config';
const SCHEDULER_STATE_SCOPE = 'diagnostics.scheduler.state';

export interface DiagnosticSchedulerConfig {
  enabled: boolean;
  tickIntervalMs: number;
  minRunIntervalMs: number;
  alertSweepEnabled: boolean;
  alertSweepMinIntervalMs: number;
  alertWindowMs: number;
  alertMinSamples: number;
  alertCooldownMs: number;
  maxScopesPerSweep: number;
  maxAlertsPerSweep: number;
  periodicDailyEnabled: boolean;
  periodicWeeklyEnabled: boolean;
  versionComparisonEnabled: boolean;
  versionMinSamplesPerVersion: number;
  versionReportCooldownMs: number;
  cleanupIntervalMs: number;
  reportRetentionDays: number;
  timeZone: string;
  /** Always defaults false; automatic scheduler NEVER dispatches outbound notifications by default. */
  outboundEnabled: false;
}

export const DEFAULT_DIAGNOSTIC_SCHEDULER_CONFIG: DiagnosticSchedulerConfig = {
  enabled: true,
  tickIntervalMs: 5 * 60_000,
  minRunIntervalMs: 60_000,
  alertSweepEnabled: true,
  alertSweepMinIntervalMs: 60_000,
  alertWindowMs: 60 * 60_000,
  alertMinSamples: 5,
  alertCooldownMs: 15 * 60_000,
  maxScopesPerSweep: 25,
  maxAlertsPerSweep: 50,
  periodicDailyEnabled: true,
  periodicWeeklyEnabled: true,
  versionComparisonEnabled: true,
  versionMinSamplesPerVersion: 5,
  versionReportCooldownMs: 6 * 60 * 60_000,
  cleanupIntervalMs: 60 * 60_000,
  reportRetentionDays: 90,
  timeZone: 'UTC',
  outboundEnabled: false,
};

export interface DiagnosticSchedulerState {
  lastObservedHostVersion: string | null;
  previousHostVersion: string | null;
  lastTickAtMs: number | null;
  lastAlertSweepAtMs: number | null;
  lastCleanupAtMs: number | null;
  lastDailyPeriodKey: string | null;
  lastWeeklyPeriodKey: string | null;
  lastVersionReportAtMs: number | null;
  completedVersionPairs: string[];
}

const EMPTY_SCHEDULER_STATE: DiagnosticSchedulerState = {
  lastObservedHostVersion: null,
  previousHostVersion: null,
  lastTickAtMs: null,
  lastAlertSweepAtMs: null,
  lastCleanupAtMs: null,
  lastDailyPeriodKey: null,
  lastWeeklyPeriodKey: null,
  lastVersionReportAtMs: null,
  completedVersionPairs: [],
};

export interface DiagnosticSchedulerTickResult {
  ok: boolean;
  skippedReason?: 'stopped' | 'in_flight' | 'disabled' | 'rate_limited';
  hostVersion?: string;
  previousHostVersion?: string | null;
  alertsEvaluated?: number;
  alertsTriggeredOrUpdated?: number;
  dailyReportId?: string | null;
  weeklyReportId?: string | null;
  versionReportId?: string | null;
  versionReportStatus?:
    | 'disabled'
    | 'no_upgrade'
    | 'already_generated'
    | 'cooldown'
    | 'waiting_for_samples'
    | 'generated';
  cleanedReportsCount?: number;
  cleanedAlertsCount?: number;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

function normalizeSchedulerConfig(
  raw: Record<string, unknown>,
  base: DiagnosticSchedulerConfig,
): DiagnosticSchedulerConfig {
  const tz =
    typeof raw.timeZone === 'string' && raw.timeZone.trim()
      ? raw.timeZone.trim()
      : base.timeZone;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    tickIntervalMs: clampInt(raw.tickIntervalMs, base.tickIntervalMs, 100, 24 * 60 * 60_000),
    minRunIntervalMs: clampInt(raw.minRunIntervalMs, base.minRunIntervalMs, 0, 24 * 60 * 60_000),
    alertSweepEnabled:
      typeof raw.alertSweepEnabled === 'boolean' ? raw.alertSweepEnabled : base.alertSweepEnabled,
    alertSweepMinIntervalMs: clampInt(
      raw.alertSweepMinIntervalMs,
      base.alertSweepMinIntervalMs,
      0,
      24 * 60 * 60_000,
    ),
    alertWindowMs: clampInt(raw.alertWindowMs, base.alertWindowMs, 60_000, 30 * 86_400_000),
    alertMinSamples: clampInt(raw.alertMinSamples, base.alertMinSamples, 1, 10_000),
    alertCooldownMs: clampInt(raw.alertCooldownMs, base.alertCooldownMs, 0, 7 * 86_400_000),
    maxScopesPerSweep: clampInt(raw.maxScopesPerSweep, base.maxScopesPerSweep, 1, 500),
    maxAlertsPerSweep: clampInt(raw.maxAlertsPerSweep, base.maxAlertsPerSweep, 1, 500),
    periodicDailyEnabled:
      typeof raw.periodicDailyEnabled === 'boolean'
        ? raw.periodicDailyEnabled
        : base.periodicDailyEnabled,
    periodicWeeklyEnabled:
      typeof raw.periodicWeeklyEnabled === 'boolean'
        ? raw.periodicWeeklyEnabled
        : base.periodicWeeklyEnabled,
    versionComparisonEnabled:
      typeof raw.versionComparisonEnabled === 'boolean'
        ? raw.versionComparisonEnabled
        : base.versionComparisonEnabled,
    versionMinSamplesPerVersion: clampInt(
      raw.versionMinSamplesPerVersion,
      base.versionMinSamplesPerVersion,
      1,
      10_000,
    ),
    versionReportCooldownMs: clampInt(
      raw.versionReportCooldownMs,
      base.versionReportCooldownMs,
      0,
      30 * 86_400_000,
    ),
    cleanupIntervalMs: clampInt(raw.cleanupIntervalMs, base.cleanupIntervalMs, 1000, 7 * 86_400_000),
    reportRetentionDays: clampInt(raw.reportRetentionDays, base.reportRetentionDays, 1, 3650),
    timeZone: tz,
    outboundEnabled: false,
  };
}

function hasTable(db: HostDatabase, name: string): boolean {
  try {
    if (!db.db.open) return false;
    return Boolean(
      db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  } catch {
    return false;
  }
}

function readSettingsJson(db: HostDatabase, scope: string): Record<string, unknown> {
  if (!hasTable(db, 'host_settings')) return {};
  try {
    const row = db.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get(scope) as { settings_json?: string } | undefined;
    if (!row?.settings_json) return {};
    return safeJsonParse<Record<string, unknown>>(row.settings_json, {});
  } catch {
    return {};
  }
}

function writeSettingsJson(
  db: HostDatabase,
  scope: string,
  value: object,
  nowMs: number,
): void {
  if (!hasTable(db, 'host_settings')) return;
  db.db
    .prepare(
      `INSERT INTO host_settings (scope, settings_json, updated_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET
         settings_json = excluded.settings_json,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(scope, JSON.stringify(value), Math.floor(nowMs));
}

function hasExistingReport(
  db: HostDatabase,
  reportType: DiagnosticReportRecord['reportType'],
  periodKey: string,
): boolean {
  if (!hasTable(db, 'diagnostic_reports')) return false;
  try {
    return Boolean(
      db.db
        .prepare(
          `SELECT 1 FROM diagnostic_reports
           WHERE report_type = ? AND period_key = ?
             AND agent_id IS NULL AND user_id IS NULL
           LIMIT 1`,
        )
        .get(reportType, periodKey),
    );
  } catch {
    return false;
  }
}

function findPriorDistinctHostVersion(db: HostDatabase, currentVersion: string): string | null {
  if (hasTable(db, 'turn_diagnostics')) {
    const row = db.db
      .prepare(
        `SELECT host_version FROM turn_diagnostics
         WHERE host_version IS NOT NULL AND TRIM(host_version) != '' AND host_version != ?
         ORDER BY created_at_ms DESC LIMIT 1`,
      )
      .get(currentVersion) as { host_version?: string } | undefined;
    if (row?.host_version) return String(row.host_version);
  }
  if (hasTable(db, 'diagnostic_bench_runs')) {
    const row = db.db
      .prepare(
        `SELECT host_version FROM diagnostic_bench_runs
         WHERE host_version IS NOT NULL AND TRIM(host_version) != '' AND host_version != ?
         ORDER BY created_at_ms DESC LIMIT 1`,
      )
      .get(currentVersion) as { host_version?: string } | undefined;
    if (row?.host_version) return String(row.host_version);
  }
  return null;
}

function countSamplesForHostVersion(db: HostDatabase, hostVersion: string): number {
  let total = 0;
  if (hasTable(db, 'turn_diagnostics')) {
    const row = db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM turn_diagnostics
         WHERE host_version = ?`,
      )
      .get(hostVersion) as { cnt?: number } | undefined;
    total += Number(row?.cnt ?? 0);
  }
  if (hasTable(db, 'diagnostic_bench_runs')) {
    const row = db.db
      .prepare(
        `SELECT COALESCE(SUM(sample_count), 0) AS cnt FROM diagnostic_bench_runs
         WHERE host_version = ?`,
      )
      .get(hostVersion) as { cnt?: number } | undefined;
    total += Number(row?.cnt ?? 0);
  }
  return total;
}

export class DiagnosticScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;
  private inFlight = false;
  private readonly defaultCfg: DiagnosticSchedulerConfig;
  private hostVersionOverride?: string;
  private onGrantsExpired?: (agentIds: string[]) => void;

  constructor(
    private readonly db: HostDatabase,
    opts?: {
      config?: Partial<DiagnosticSchedulerConfig>;
      hostVersion?: string;
      onGrantsExpired?: (agentIds: string[]) => void;
    },
  ) {
    this.defaultCfg = normalizeSchedulerConfig(
      (opts?.config ?? {}) as Record<string, unknown>,
      DEFAULT_DIAGNOSTIC_SCHEDULER_CONFIG,
    );
    this.hostVersionOverride = opts?.hostVersion;
    this.onGrantsExpired = opts?.onGrantsExpired;
  }

  getHostVersion(): string {
    return resolveHostVersion(this.hostVersionOverride);
  }

  setHostVersion(version: string): void {
    this.hostVersionOverride = version;
  }

  getConfig(): DiagnosticSchedulerConfig {
    const saved = readSettingsJson(this.db, SCHEDULER_CONFIG_SCOPE);
    return normalizeSchedulerConfig(saved, this.defaultCfg);
  }

  updateConfig(
    patch: Partial<Omit<DiagnosticSchedulerConfig, 'outboundEnabled'>>,
    nowMs = Date.now(),
  ): DiagnosticSchedulerConfig {
    const cur = this.getConfig();
    const next = normalizeSchedulerConfig(
      { ...cur, ...patch, outboundEnabled: false },
      this.defaultCfg,
    );
    if (this.db.db.open) {
      writeSettingsJson(this.db, SCHEDULER_CONFIG_SCOPE, next, nowMs);
    }
    if (this.started && !this.stopped) {
      this.armTimer(next);
    }
    return next;
  }

  getState(): DiagnosticSchedulerState {
    const raw = readSettingsJson(this.db, SCHEDULER_STATE_SCOPE);
    return {
      lastObservedHostVersion:
        typeof raw.lastObservedHostVersion === 'string' && raw.lastObservedHostVersion.trim()
          ? raw.lastObservedHostVersion
          : null,
      previousHostVersion:
        typeof raw.previousHostVersion === 'string' && raw.previousHostVersion.trim()
          ? raw.previousHostVersion
          : null,
      lastTickAtMs: typeof raw.lastTickAtMs === 'number' ? raw.lastTickAtMs : null,
      lastAlertSweepAtMs:
        typeof raw.lastAlertSweepAtMs === 'number' ? raw.lastAlertSweepAtMs : null,
      lastCleanupAtMs: typeof raw.lastCleanupAtMs === 'number' ? raw.lastCleanupAtMs : null,
      lastDailyPeriodKey:
        typeof raw.lastDailyPeriodKey === 'string' ? raw.lastDailyPeriodKey : null,
      lastWeeklyPeriodKey:
        typeof raw.lastWeeklyPeriodKey === 'string' ? raw.lastWeeklyPeriodKey : null,
      lastVersionReportAtMs:
        typeof raw.lastVersionReportAtMs === 'number' ? raw.lastVersionReportAtMs : null,
      completedVersionPairs: Array.isArray(raw.completedVersionPairs)
        ? raw.completedVersionPairs.filter((x): x is string => typeof x === 'string').slice(-25)
        : [],
    };
  }

  isRunning(): boolean {
    return this.started && !this.stopped && this.timer !== null;
  }

  start(): void {
    this.stopped = false;
    this.started = true;
    const cfg = this.getConfig();
    this.armTimer(cfg);
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private armTimer(cfg: DiagnosticSchedulerConfig): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!cfg.enabled || this.stopped) return;
    this.timer = setInterval(() => {
      try {
        this.tick(Date.now());
      } catch {
        // never crash background loop
      }
    }, cfg.tickIntervalMs);
    this.timer.unref?.();
  }

  private saveState(state: DiagnosticSchedulerState, nowMs: number): void {
    if (this.stopped || !this.db.db.open) return;
    writeSettingsJson(this.db, SCHEDULER_STATE_SCOPE, state, nowMs);
  }

  private isCancelled(): boolean {
    return this.stopped || !this.db.db.open;
  }

  tick(nowMs = Date.now(), opts?: { force?: boolean }): DiagnosticSchedulerTickResult {
    if (this.isCancelled()) {
      return { ok: false, skippedReason: 'stopped' };
    }
    if (this.inFlight) {
      return { ok: false, skippedReason: 'in_flight' };
    }

    const cfg = this.getConfig();
    if (!cfg.enabled && !opts?.force) {
      return { ok: false, skippedReason: 'disabled' };
    }

    const state = this.getState();
    const currentVersion = this.getHostVersion();
    const versionChanged =
      state.lastObservedHostVersion !== null && state.lastObservedHostVersion !== currentVersion;
    if (
      !opts?.force &&
      !versionChanged &&
      state.lastTickAtMs !== null &&
      cfg.minRunIntervalMs > 0 &&
      nowMs - state.lastTickAtMs < cfg.minRunIntervalMs
    ) {
      return { ok: false, skippedReason: 'rate_limited' };
    }

    this.inFlight = true;
    try {
      if (this.isCancelled()) {
        return { ok: false, skippedReason: 'stopped' };
      }

      if (versionChanged) {
        state.previousHostVersion = state.lastObservedHostVersion;
        state.lastObservedHostVersion = currentVersion;
      } else if (!state.lastObservedHostVersion) {
        const prior = findPriorDistinctHostVersion(this.db, currentVersion);
        state.previousHostVersion = prior;
        state.lastObservedHostVersion = currentVersion;
      }

      let cleanedReportsCount = 0;
      let cleanedAlertsCount = 0;
      if (
        state.lastCleanupAtMs === null ||
        nowMs - state.lastCleanupAtMs >= cfg.cleanupIntervalMs
      ) {
        const cutoffMs = nowMs - cfg.reportRetentionDays * 86_400_000;
        if (!this.isCancelled() && hasTable(this.db, 'diagnostic_reports')) {
          cleanedReportsCount = Number(
            this.db.db
              .prepare('DELETE FROM diagnostic_reports WHERE created_at_ms < ?')
              .run(cutoffMs).changes ?? 0,
          );
        }
        if (!this.isCancelled() && hasTable(this.db, 'diagnostic_alerts')) {
          cleanedAlertsCount = Number(
            this.db.db
              .prepare(
                "DELETE FROM diagnostic_alerts WHERE status = 'resolved' AND resolved_at_ms IS NOT NULL AND resolved_at_ms < ?",
              )
              .run(cutoffMs).changes ?? 0,
          );
        }
        if (!this.isCancelled() && this.onGrantsExpired && hasTable(this.db, 'diagnostic_grants')) {
          const expiredRows = this.db.db
            .prepare(
              `SELECT DISTINCT agent_id FROM diagnostic_grants
               WHERE revoked_at_ms IS NULL AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
            )
            .all(nowMs) as Array<{ agent_id?: string }>;
          const ids = expiredRows
            .map((r) => (typeof r.agent_id === 'string' ? r.agent_id : ''))
            .filter(Boolean);
          if (ids.length > 0) this.onGrantsExpired(ids);
        }
        state.lastCleanupAtMs = nowMs;
      }

      let alertsEvaluated = 0;
      let alertsTriggeredOrUpdated = 0;
      if (
        !this.isCancelled() &&
        cfg.alertSweepEnabled &&
        (opts?.force ||
          state.lastAlertSweepAtMs === null ||
          nowMs - state.lastAlertSweepAtMs >= cfg.alertSweepMinIntervalMs)
      ) {
        const sinceMs = nowMs - cfg.alertWindowMs;
        const scopeMap = new Map<string, { agentId: string; userId: string }>();
        if (hasTable(this.db, 'turn_diagnostics')) {
          const rows = this.db.db
            .prepare(
              `SELECT agent_id, user_id, MAX(created_at_ms) AS latest_ms
               FROM turn_diagnostics
               WHERE created_at_ms >= ? AND agent_id IS NOT NULL AND user_id IS NOT NULL
               GROUP BY agent_id, user_id
               ORDER BY latest_ms DESC
               LIMIT ?`,
            )
            .all(sinceMs, cfg.maxScopesPerSweep) as Array<Record<string, unknown>>;
          for (const r of rows) {
            const agentId = String(r.agent_id ?? '').trim();
            const userId = String(r.user_id ?? '').trim();
            if (agentId && userId) scopeMap.set(`${agentId}\0${userId}`, { agentId, userId });
          }
        }
        if (
          scopeMap.size < cfg.maxScopesPerSweep &&
          hasTable(this.db, 'diagnostic_error_events')
        ) {
          const rows = this.db.db
            .prepare(
              `SELECT agent_id, user_id, MAX(created_at_ms) AS latest_ms
               FROM diagnostic_error_events
               WHERE created_at_ms >= ? AND agent_id IS NOT NULL AND user_id IS NOT NULL
               GROUP BY agent_id, user_id
               ORDER BY latest_ms DESC
               LIMIT ?`,
            )
            .all(sinceMs, cfg.maxScopesPerSweep) as Array<Record<string, unknown>>;
          for (const r of rows) {
            if (scopeMap.size >= cfg.maxScopesPerSweep) break;
            const agentId = String(r.agent_id ?? '').trim();
            const userId = String(r.user_id ?? '').trim();
            if (agentId && userId) scopeMap.set(`${agentId}\0${userId}`, { agentId, userId });
          }
        }

        const recordOutcomes = (outcomes: ReturnType<typeof runDiagnosticAlertSweep>) => {
          alertsEvaluated += outcomes.length;
          for (const o of outcomes) {
            if (
              o.action === 'fired' ||
              o.action === 'merged_in_cooldown' ||
              o.action === 'merged_refired' ||
              o.action === 'resolved'
            ) {
              alertsTriggeredOrUpdated += 1;
            }
          }
        };

        for (const scope of scopeMap.values()) {
          if (this.isCancelled()) break;
          if (alertsEvaluated >= cfg.maxAlertsPerSweep) break;
          recordOutcomes(
            runDiagnosticAlertSweep(this.db, {
              agentId: scope.agentId,
              userId: scope.userId,
              windowMs: cfg.alertWindowMs,
              minSamples: cfg.alertMinSamples,
              cooldownMs: cfg.alertCooldownMs,
              nowMs,
            }),
          );
        }

        if (!this.isCancelled() && alertsEvaluated < cfg.maxAlertsPerSweep) {
          recordOutcomes(
            runDiagnosticAlertSweep(this.db, {
              windowMs: cfg.alertWindowMs,
              minSamples: cfg.alertMinSamples,
              cooldownMs: cfg.alertCooldownMs,
              nowMs,
            }),
          );
        }
        state.lastAlertSweepAtMs = nowMs;
      }

      let dailyReportId: string | null = null;
      if (!this.isCancelled() && cfg.periodicDailyEnabled) {
        const dailyKey = computeDailyPeriodKey(nowMs, cfg.timeZone);
        if (
          state.lastDailyPeriodKey !== dailyKey &&
          !hasExistingReport(this.db, 'periodic_daily', dailyKey)
        ) {
          const rep = generatePeriodicDiagnosticReport(this.db, {
            reportType: 'periodic_daily',
            hostVersion: currentVersion,
            timeZone: cfg.timeZone,
            outboundEnabled: false,
            nowMs,
          });
          dailyReportId = rep.id;
        }
        state.lastDailyPeriodKey = dailyKey;
      }

      let weeklyReportId: string | null = null;
      if (!this.isCancelled() && cfg.periodicWeeklyEnabled) {
        const weeklyKey = computeIsoWeekKey(nowMs, cfg.timeZone);
        if (
          state.lastWeeklyPeriodKey !== weeklyKey &&
          !hasExistingReport(this.db, 'periodic_weekly', weeklyKey)
        ) {
          const rep = generatePeriodicDiagnosticReport(this.db, {
            reportType: 'periodic_weekly',
            hostVersion: currentVersion,
            timeZone: cfg.timeZone,
            outboundEnabled: false,
            nowMs,
          });
          weeklyReportId = rep.id;
        }
        state.lastWeeklyPeriodKey = weeklyKey;
      }

      let versionReportId: string | null = null;
      let versionReportStatus: DiagnosticSchedulerTickResult['versionReportStatus'] = 'no_upgrade';
      if (!cfg.versionComparisonEnabled) {
        versionReportStatus = 'disabled';
      } else if (state.previousHostVersion && !this.isCancelled()) {
        const baseline = state.previousHostVersion;
        const pairKey = `${baseline}->${currentVersion}`;
        if (
          state.completedVersionPairs.includes(pairKey) ||
          hasExistingReport(this.db, 'version_comparison', pairKey)
        ) {
          if (!state.completedVersionPairs.includes(pairKey)) {
            state.completedVersionPairs = [...state.completedVersionPairs, pairKey].slice(-25);
          }
          versionReportStatus = 'already_generated';
        } else if (
          state.lastVersionReportAtMs !== null &&
          cfg.versionReportCooldownMs > 0 &&
          nowMs - state.lastVersionReportAtMs < cfg.versionReportCooldownMs
        ) {
          versionReportStatus = 'cooldown';
        } else {
          const baseSamples = countSamplesForHostVersion(this.db, baseline);
          const headSamples = countSamplesForHostVersion(this.db, currentVersion);
          if (
            baseSamples >= cfg.versionMinSamplesPerVersion &&
            headSamples >= cfg.versionMinSamplesPerVersion
          ) {
            const rep = generateVersionPerformanceReport(this.db, {
              hostVersion: currentVersion,
              baselineVersion: baseline,
              outboundEnabled: false,
              nowMs,
            });
            versionReportId = rep.id;
            versionReportStatus = 'generated';
            state.lastVersionReportAtMs = nowMs;
            state.completedVersionPairs = [...state.completedVersionPairs, pairKey].slice(-25);
          } else {
            versionReportStatus = 'waiting_for_samples';
          }
        }
      }

      state.lastTickAtMs = nowMs;
      this.saveState(state, nowMs);

      return {
        ok: true,
        hostVersion: currentVersion,
        previousHostVersion: state.previousHostVersion,
        alertsEvaluated,
        alertsTriggeredOrUpdated,
        dailyReportId,
        weeklyReportId,
        versionReportId,
        versionReportStatus,
        cleanedReportsCount,
        cleanedAlertsCount,
      };
    } finally {
      this.inFlight = false;
    }
  }
}
