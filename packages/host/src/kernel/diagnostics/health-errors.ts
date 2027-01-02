import type { HostDatabase } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import { redactTraceAttributeString } from '../engine/trace-telemetry.js';

export type DiagnosticErrorLayer =
  | 'transport'
  | 'auth'
  | 'rate_limit'
  | 'provider'
  | 'tool_plugin'
  | 'context_overflow'
  | 'timeout'
  | 'validation'
  | 'internal';

export type DiagnosticErrorSeverity = 'info' | 'warning' | 'critical';

export interface ClassifiedDiagnosticError {
  layer: DiagnosticErrorLayer;
  severity: DiagnosticErrorSeverity;
  retryable: boolean;
  code: string;
  sanitizedSummary: string;
}

export function classifyDiagnosticError(
  errOrMessage: unknown,
  opts?: { source?: 'llm' | 'plugin' | 'connector' | 'tool' | 'host'; statusCode?: number | null },
): ClassifiedDiagnosticError {
  const rawMsg =
    errOrMessage instanceof Error
      ? errOrMessage.message
      : typeof errOrMessage === 'string'
        ? errOrMessage
        : String(errOrMessage ?? 'unknown error');
  const sanitized = redactTraceAttributeString(rawMsg).slice(0, 240);
  const lower = sanitized.toLowerCase();
  const status = opts?.statusCode ?? (errOrMessage && typeof errOrMessage === 'object' ? Number((errOrMessage as { status?: unknown }).status) : NaN);

  if (
    status === 401 ||
    status === 403 ||
    /auth_required|unauthorized|invalid_api_key|invalid api key|forbidden|token expired|expired oauth/i.test(lower)
  ) {
    return { layer: 'auth', severity: 'critical', retryable: false, code: 'auth_error', sanitizedSummary: sanitized };
  }
  if (status === 429 || /rate.?limit|too many requests|quota exceeded|429/i.test(lower)) {
    return { layer: 'rate_limit', severity: 'warning', retryable: true, code: 'rate_limited', sanitizedSummary: sanitized };
  }
  if (
    (errOrMessage instanceof Error && errOrMessage.name === 'TimeoutError') ||
    /timed?\s*out|etimedout|timeout/i.test(lower)
  ) {
    return { layer: 'timeout', severity: 'warning', retryable: true, code: 'timeout', sanitizedSummary: sanitized };
  }
  if (/context_length_exceeded|maximum context length|too many tokens|input.*limit|prompt is too long/i.test(lower)) {
    return { layer: 'context_overflow', severity: 'warning', retryable: false, code: 'context_overflow', sanitizedSummary: sanitized };
  }
  if (/econnrefused|econnreset|enotfound|epipe|socket hang up|network|fetch failed|dns|tls|502|503|504/i.test(lower) || status === 502 || status === 503 || status === 504) {
    return { layer: 'transport', severity: 'warning', retryable: true, code: 'transport_error', sanitizedSummary: sanitized };
  }
  if (status === 400 || /invalid|required|missing|schema|validation|bad request/i.test(lower)) {
    return { layer: 'validation', severity: 'info', retryable: false, code: 'validation_error', sanitizedSummary: sanitized };
  }
  if (opts?.source === 'llm') {
    return { layer: 'provider', severity: 'warning', retryable: false, code: 'provider_error', sanitizedSummary: sanitized };
  }
  if (opts?.source === 'plugin' || opts?.source === 'connector' || opts?.source === 'tool') {
    return { layer: 'tool_plugin', severity: 'warning', retryable: false, code: 'plugin_or_tool_error', sanitizedSummary: sanitized };
  }
  return { layer: 'internal', severity: 'critical', retryable: false, code: 'internal_error', sanitizedSummary: sanitized };
}

function hasDiagnosticHealthTables(db: HostDatabase): boolean {
  try {
    return Boolean(
      db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_plugin_stats'").get(),
    );
  } catch {
    return false;
  }
}

export function recordDiagnosticSourceOutcome(
  db: HostDatabase,
  params: {
    source: 'llm' | 'plugin' | 'connector' | 'tool' | 'host';
    sourceId: string;
    ok: boolean;
    latencyMs?: number | null;
    agentId?: string | null;
    userId?: string | null;
    scenario?: string | null;
    error?: unknown;
    statusCode?: number | null;
    nowMs?: number;
  },
): void {
  if (!hasDiagnosticHealthTables(db)) return;
  const nowMs = params.nowMs ?? Date.now();
  const latency =
    typeof params.latencyMs === 'number' && Number.isFinite(params.latencyMs) && params.latencyMs >= 0
      ? Math.round(params.latencyMs)
      : null;

  const classified = params.ok
    ? null
    : classifyDiagnosticError(params.error ?? 'operation failed', {
        source: params.source,
        statusCode: params.statusCode,
      });

  try {
    if (params.source === 'plugin' || params.source === 'connector') {
      const sourceKey = `${params.source}:${params.sourceId}`;
      const prev = db.db
        .prepare('SELECT total_calls, avg_latency_ms FROM diagnostic_plugin_stats WHERE source_key = ?')
        .get(sourceKey) as { total_calls?: number; avg_latency_ms?: number | null } | undefined;
      const prevCalls = Number(prev?.total_calls ?? 0);
      const prevAvg =
        prev?.avg_latency_ms !== null && prev?.avg_latency_ms !== undefined
          ? Number(prev.avg_latency_ms)
          : null;
      const nextAvg =
        latency === null
          ? prevAvg
          : prevAvg === null || prevCalls === 0
            ? latency
            : Math.round((prevAvg * prevCalls + latency) / (prevCalls + 1));

      db.db
        .prepare(
          `INSERT INTO diagnostic_plugin_stats (
             source_key, source_type, source_id, total_calls, success_calls, error_calls,
             timeout_calls, auth_error_calls, consecutive_failures, last_latency_ms, avg_latency_ms,
             last_success_at_ms, last_error_at_ms, last_error_layer, last_error_summary, updated_at_ms
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_key) DO UPDATE SET
             total_calls = total_calls + 1,
             success_calls = success_calls + excluded.success_calls,
             error_calls = error_calls + excluded.error_calls,
             timeout_calls = timeout_calls + excluded.timeout_calls,
             auth_error_calls = auth_error_calls + excluded.auth_error_calls,
             consecutive_failures = CASE WHEN excluded.error_calls > 0 THEN consecutive_failures + 1 ELSE 0 END,
             last_latency_ms = COALESCE(excluded.last_latency_ms, last_latency_ms),
             avg_latency_ms = ?,
             last_success_at_ms = COALESCE(excluded.last_success_at_ms, last_success_at_ms),
             last_error_at_ms = COALESCE(excluded.last_error_at_ms, last_error_at_ms),
             last_error_layer = CASE WHEN excluded.error_calls > 0 THEN excluded.last_error_layer ELSE last_error_layer END,
             last_error_summary = CASE WHEN excluded.error_calls > 0 THEN excluded.last_error_summary ELSE last_error_summary END,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          sourceKey,
          params.source,
          params.sourceId,
          params.ok ? 1 : 0,
          params.ok ? 0 : 1,
          classified?.layer === 'timeout' ? 1 : 0,
          classified?.layer === 'auth' ? 1 : 0,
          params.ok ? 0 : 1,
          latency,
          nextAvg,
          params.ok ? nowMs : null,
          params.ok ? null : nowMs,
          classified?.layer ?? null,
          classified?.sanitizedSummary ?? null,
          nowMs,
          nextAvg,
        );
    }

    if (!params.ok && classified) {
      db.db
        .prepare(
          `INSERT INTO diagnostic_error_events (
            id, agent_id, user_id, scenario, source, source_id, layer, severity, code, retryable, signature, latency_ms, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `derr-${uuid().slice(0, 12)}`,
          params.agentId ?? null,
          params.userId ?? null,
          params.scenario ?? null,
          params.source,
          params.sourceId.slice(0, 120),
          classified.layer,
          classified.severity,
          classified.code,
          classified.retryable ? 1 : 0,
          classified.sanitizedSummary,
          latency,
          nowMs,
        );
    }
  } catch {
    // telemetry must never break tool or plugin execution
  }
}

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'disabled' | 'unknown';

export interface PluginConnectorHealthItem {
  sourceKey: string;
  sourceType: 'plugin' | 'connector';
  id: string;
  name: string;
  enabled: boolean;
  available: boolean;
  status: HealthStatus;
  totalCalls: number;
  successCalls: number;
  errorCalls: number;
  errorRate: number | null;
  timeoutCalls: number;
  authErrorCalls: number;
  consecutiveFailures: number;
  avgLatencyMs: number | null;
  lastErrorLayer: string | null;
  lastErrorSummary: string | null;
  lastSuccessAtMs: number | null;
  lastErrorAtMs: number | null;
}

export function getPluginAndConnectorHealth(
  db: HostDatabase,
  opts?: {
    userId?: string;
    role?: 'admin' | 'member';
    agentId?: string;
    scenario?: string | null;
    allowedScenarios?: readonly string[] | null;
    sinceMs?: number;
  },
) {
  const statsMap = new Map<string, Record<string, unknown>>();
  if (hasDiagnosticHealthTables(db)) {
    const statRows = db.db.prepare('SELECT * FROM diagnostic_plugin_stats').all() as Record<string, unknown>[];
    for (const r of statRows) {
      statsMap.set(String(r.source_key), r);
    }
  }

  const items: PluginConnectorHealthItem[] = [];

  try {
    const pluginRows = db.db
      .prepare("SELECT id, name, enabled, available FROM plugins WHERE id != 'cua-driver' ORDER BY name ASC")
      .all() as Array<{ id: string; name: string; enabled: number; available: number }>;
    for (const p of pluginRows) {
      const key = `plugin:${p.id}`;
      const st = statsMap.get(key);
      const totalCalls = Number(st?.total_calls ?? 0);
      const successCalls = Number(st?.success_calls ?? 0);
      const errorCalls = Number(st?.error_calls ?? 0);
      const timeoutCalls = Number(st?.timeout_calls ?? 0);
      const authErrorCalls = Number(st?.auth_error_calls ?? 0);
      const consecutiveFailures = Number(st?.consecutive_failures ?? 0);
      const errorRate = totalCalls > 0 ? Math.round((errorCalls / totalCalls) * 1000) / 1000 : null;
      const enabled = Boolean(p.enabled);
      const available = Boolean(p.available);
      let status: HealthStatus = 'healthy';
      if (!enabled) status = 'disabled';
      else if (!available || consecutiveFailures >= 3 || (totalCalls >= 5 && (errorRate ?? 0) >= 0.5)) status = 'unhealthy';
      else if (consecutiveFailures >= 1 || (totalCalls >= 5 && (errorRate ?? 0) >= 0.2)) status = 'degraded';

      items.push({
        sourceKey: key,
        sourceType: 'plugin',
        id: p.id,
        name: p.name,
        enabled,
        available,
        status,
        totalCalls,
        successCalls,
        errorCalls,
        errorRate,
        timeoutCalls,
        authErrorCalls,
        consecutiveFailures,
        avgLatencyMs:
          st?.avg_latency_ms !== null && st?.avg_latency_ms !== undefined ? Number(st.avg_latency_ms) : null,
        lastErrorLayer: st?.last_error_layer ? String(st.last_error_layer) : null,
        lastErrorSummary: st?.last_error_summary ? String(st.last_error_summary) : null,
        lastSuccessAtMs:
          st?.last_success_at_ms !== null && st?.last_success_at_ms !== undefined
            ? Number(st.last_success_at_ms)
            : null,
        lastErrorAtMs:
          st?.last_error_at_ms !== null && st?.last_error_at_ms !== undefined
            ? Number(st.last_error_at_ms)
            : null,
      });
    }
  } catch {
    // ignore if table absent
  }

  for (const [key, st] of statsMap.entries()) {
    if (!key.startsWith('plugin:')) continue;
    const pid = String(st.source_id || key.slice('plugin:'.length));
    if (items.some((i) => i.sourceKey === key)) continue;
    const totalCalls = Number(st.total_calls ?? 0);
    const successCalls = Number(st.success_calls ?? 0);
    const errorCalls = Number(st.error_calls ?? 0);
    const timeoutCalls = Number(st.timeout_calls ?? 0);
    const authErrorCalls = Number(st.auth_error_calls ?? 0);
    const consecutiveFailures = Number(st.consecutive_failures ?? 0);
    const errorRate = totalCalls > 0 ? Math.round((errorCalls / totalCalls) * 1000) / 1000 : null;
    let status: HealthStatus = 'healthy';
    if (consecutiveFailures >= 3 || (totalCalls >= 5 && (errorRate ?? 0) >= 0.5)) status = 'unhealthy';
    else if (consecutiveFailures >= 1 || (totalCalls >= 5 && (errorRate ?? 0) >= 0.2)) status = 'degraded';
    items.push({
      sourceKey: key,
      sourceType: 'plugin',
      id: pid,
      name: pid,
      enabled: true,
      available: true,
      status,
      totalCalls,
      successCalls,
      errorCalls,
      errorRate,
      timeoutCalls,
      authErrorCalls,
      consecutiveFailures,
      avgLatencyMs:
        st.avg_latency_ms !== null && st.avg_latency_ms !== undefined ? Number(st.avg_latency_ms) : null,
      lastErrorLayer: st.last_error_layer ? String(st.last_error_layer) : null,
      lastErrorSummary: st.last_error_summary ? String(st.last_error_summary) : null,
      lastSuccessAtMs:
        st.last_success_at_ms !== null && st.last_success_at_ms !== undefined
          ? Number(st.last_success_at_ms)
          : null,
      lastErrorAtMs:
        st.last_error_at_ms !== null && st.last_error_at_ms !== undefined
          ? Number(st.last_error_at_ms)
          : null,
    });
  }

  try {
    const isAdmin = opts?.role === 'admin' && !opts?.userId;
    const connRows = (
      isAdmin
        ? db.db.prepare('SELECT id, name, enabled, status, last_error, owner_user_id, shared_with_members FROM connectors ORDER BY name ASC').all()
        : db.db
            .prepare(
              'SELECT id, name, enabled, status, last_error, owner_user_id, shared_with_members FROM connectors WHERE owner_user_id = ? OR shared_with_members = 1 ORDER BY name ASC',
            )
            .all(opts?.userId ?? '')
    ) as Array<{
      id: string;
      name: string;
      enabled: number;
      status: string | null;
      last_error: string | null;
    }>;

    for (const c of connRows) {
      const key = `connector:${c.id}`;
      const st = statsMap.get(key);
      const totalCalls = Number(st?.total_calls ?? 0);
      const successCalls = Number(st?.success_calls ?? 0);
      const errorCalls = Number(st?.error_calls ?? 0);
      const timeoutCalls = Number(st?.timeout_calls ?? 0);
      const authErrorCalls = Number(st?.auth_error_calls ?? 0);
      const consecutiveFailures = Number(st?.consecutive_failures ?? 0);
      const errorRate = totalCalls > 0 ? Math.round((errorCalls / totalCalls) * 1000) / 1000 : null;
      const enabled = Boolean(c.enabled);
      const connStatus = String(c.status || 'unknown');
      let status: HealthStatus = 'healthy';
      if (!enabled) status = 'disabled';
      else if (connStatus === 'error' || connStatus === 'auth-required' || consecutiveFailures >= 3) status = 'unhealthy';
      else if (consecutiveFailures >= 1 || (totalCalls >= 5 && (errorRate ?? 0) >= 0.2)) status = 'degraded';
      else if (connStatus === 'unknown' && totalCalls === 0) status = 'unknown';

      items.push({
        sourceKey: key,
        sourceType: 'connector',
        id: c.id,
        name: c.name,
        enabled,
        available: connStatus !== 'error',
        status,
        totalCalls,
        successCalls,
        errorCalls,
        errorRate,
        timeoutCalls,
        authErrorCalls,
        consecutiveFailures,
        avgLatencyMs:
          st?.avg_latency_ms !== null && st?.avg_latency_ms !== undefined ? Number(st.avg_latency_ms) : null,
        lastErrorLayer: st?.last_error_layer
          ? String(st.last_error_layer)
          : connStatus === 'auth-required'
            ? 'auth'
            : null,
        lastErrorSummary: st?.last_error_summary
          ? String(st.last_error_summary)
          : c.last_error
            ? redactTraceAttributeString(c.last_error).slice(0, 200)
            : null,
        lastSuccessAtMs:
          st?.last_success_at_ms !== null && st?.last_success_at_ms !== undefined
            ? Number(st.last_success_at_ms)
            : null,
        lastErrorAtMs:
          st?.last_error_at_ms !== null && st?.last_error_at_ms !== undefined
            ? Number(st.last_error_at_ms)
            : null,
      });
    }
  } catch {
    // ignore
  }

  // Error stratification summary
  const errorLayers: Record<string, number> = {};
  const errorSources: Record<string, number> = {};
  let totalErrors = 0;

  if (hasDiagnosticHealthTables(db)) {
    const clauses: string[] = [];
    const bind: unknown[] = [];
    if (opts?.userId && opts?.role !== 'admin') {
      clauses.push('user_id = ?');
      bind.push(opts.userId);
    }
    if (opts?.agentId) {
      clauses.push('agent_id = ?');
      bind.push(opts.agentId);
    }
    if (opts?.scenario) {
      clauses.push('scenario = ?');
      bind.push(opts.scenario);
    } else if (Array.isArray(opts?.allowedScenarios) && opts.allowedScenarios.length > 0) {
      const ph = opts.allowedScenarios.map(() => '?').join(', ');
      clauses.push(`scenario IN (${ph})`);
      bind.push(...opts.allowedScenarios);
    }
    if (typeof opts?.sinceMs === 'number' && Number.isFinite(opts.sinceMs)) {
      clauses.push('created_at_ms >= ?');
      bind.push(Math.floor(opts.sinceMs));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const errRows = db.db
      .prepare(`SELECT layer, source, COUNT(*) AS c FROM diagnostic_error_events ${where} GROUP BY layer, source`)
      .all(...bind) as Array<{ layer: string; source: string; c: number }>;
    for (const er of errRows) {
      const cnt = Number(er.c ?? 0);
      totalErrors += cnt;
      errorLayers[er.layer] = (errorLayers[er.layer] ?? 0) + cnt;
      errorSources[er.source] = (errorSources[er.source] ?? 0) + cnt;
    }
  }

  return {
    items,
    summary: {
      total: items.length,
      healthy: items.filter((i) => i.status === 'healthy').length,
      degraded: items.filter((i) => i.status === 'degraded').length,
      unhealthy: items.filter((i) => i.status === 'unhealthy').length,
      disabled: items.filter((i) => i.status === 'disabled').length,
      unknown: items.filter((i) => i.status === 'unknown').length,
    },
    errorStratification: {
      totalErrors,
      byLayer: errorLayers,
      bySource: errorSources,
    },
  };
}
