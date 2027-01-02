import type { HostDatabase } from '../../storage/db.js';
import { safeJsonParse } from '../../storage/db-helpers.js';
import { uuid } from '../../util/ids.js';
import { redactTraceAttributeString } from '../engine/trace-telemetry.js';
import type {
  BlockFingerprints,
  DiagnosticBlockKey,
  PrefixAttributionFacts,
  PrefixAttributionHypothesis,
} from './prefix-attribution.js';

export type TurnDiagnosticStatus = 'ok' | 'error' | 'cancelled' | 'preempted';

export interface TurnDiagnosticEntry {
  id?: string;
  turnId: string;
  requestId: string;
  agentId: string;
  botId: string;
  userId: string;
  scenario: string | null;
  stepIndex: number;
  providerId: string | null;
  profileId: string | null;
  model: string | null;
  apiFormat: string | null;
  status: TurnDiagnosticStatus;
  errorCategory: string | null;
  promptAssemblyMs: number | null;
  firstEventMs: number | null;
  firstEventKind: string | null;
  firstVisibleTextMs: number | null;
  ttftMs: number | null;
  reasoningMs: number | null;
  generationMs: number | null;
  toolExecutionMs: number | null;
  totalDurationMs: number | null;
  retryCount: number;
  failoverCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheReported: boolean | null;
  cacheReadReported?: boolean | null;
  cacheWriteReported?: boolean | null;
  cacheHitRate: number | null;
  prefixStatus: string | null;
  blockFingerprints: BlockFingerprints | Record<string, unknown>;
  changedBlocks: DiagnosticBlockKey[] | string[];
  attributionFacts: PrefixAttributionFacts | Record<string, unknown>;
  attributionHypotheses: PrefixAttributionHypothesis[];
  hostVersion: string | null;
  createdAtMs: number;
}

function nullableFiniteInt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function nullableFiniteFloat(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function sanitizeOptStr(v: unknown, maxLen = 120): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  return redactTraceAttributeString(trimmed).slice(0, maxLen);
}

function sanitizeJsonValue(val: unknown): unknown {
  if (val === null || val === undefined || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'string') {
    return redactTraceAttributeString(val).slice(0, 400);
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeJsonValue(item));
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k === 'prompt' || k === 'messages' || k === 'content' || k === 'apiKey' || k === 'secret') continue;
      out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return null;
}

function hasTurnDiagnosticsTable(db: HostDatabase): boolean {
  try {
    return Boolean(
      db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_diagnostics'").get(),
    );
  } catch {
    return false;
  }
}

function resolveBoolInt(v: unknown): boolean | null {
  return v === 1 ? true : v === 0 ? false : null;
}

function resolveCacheFlagsFromRow(r: Record<string, unknown>, cacheReadTokens: number | null, cacheWriteTokens: number | null) {
  const legacyReported = resolveBoolInt(r.cache_reported);
  const rawReadReported = resolveBoolInt(r.cache_read_reported);
  const rawWriteReported = resolveBoolInt(r.cache_write_reported);
  // Pre-migration fallback: if cache_read_reported was absent, treat missing read tokens as unreported
  // (fixing earlier write-only rows where cache_reported=1 but cache_read_tokens IS NULL).
  const cacheReadReported =
    rawReadReported !== null
      ? rawReadReported
      : legacyReported === true
        ? cacheReadTokens !== null
        : legacyReported === false
          ? false
          : null;
  const cacheWriteReported =
    rawWriteReported !== null
      ? rawWriteReported
      : cacheWriteTokens !== null
        ? true
        : legacyReported === false
          ? false
          : null;
  return { cacheReadReported, cacheWriteReported };
}

function computeValidHitRate(
  cacheReadReported: boolean | null,
  cacheReadTokens: number | null,
  inputTokens: number | null,
): number | null {
  if (cacheReadReported !== true || cacheReadTokens === null || inputTokens === null || inputTokens <= 0) {
    return null;
  }
  return Math.round(Math.min(1, Math.max(0, cacheReadTokens / inputTokens)) * 1000) / 1000;
}

export function recordTurnDiagnostic(db: HostDatabase, entry: TurnDiagnosticEntry): string | null {
  if (!hasTurnDiagnosticsTable(db)) return null;
  const id = entry.id || `tdiag-${uuid().slice(0, 12)}`;
  const createdAtMs =
    Number.isFinite(entry.createdAtMs) && entry.createdAtMs > 0
      ? Math.floor(entry.createdAtMs)
      : Date.now();
  const readTokens = nullableFiniteInt(entry.cacheReadTokens);
  const writeTokens = nullableFiniteInt(entry.cacheWriteTokens);
  const inputTokens = nullableFiniteInt(entry.inputTokens);
  const cacheReadReported =
    entry.cacheReadReported !== undefined
      ? entry.cacheReadReported
      : entry.cacheReported === true
        ? readTokens !== null
        : entry.cacheReported === false
          ? false
          : null;
  const cacheWriteReported =
    entry.cacheWriteReported !== undefined
      ? entry.cacheWriteReported
      : writeTokens !== null
        ? true
        : entry.cacheReported === false
          ? false
          : null;
  const cacheReportedInt =
    cacheReadReported === true ? 1 : cacheReadReported === false ? 0 : null;
  const cacheReadReportedInt =
    cacheReadReported === true ? 1 : cacheReadReported === false ? 0 : null;
  const cacheWriteReportedInt =
    cacheWriteReported === true ? 1 : cacheWriteReported === false ? 0 : null;
  const effReadTokens = cacheReadReported === true ? readTokens : null;
  const effWriteTokens = cacheWriteReported === true ? writeTokens : null;
  const effHitRate =
    cacheReadReported === true && effReadTokens !== null && inputTokens !== null && inputTokens > 0
      ? (nullableFiniteFloat(entry.cacheHitRate) ?? computeValidHitRate(true, effReadTokens, inputTokens))
      : null;

  try {
    db.db
      .prepare(
        `INSERT OR REPLACE INTO turn_diagnostics (
          id, turn_id, request_id, agent_id, bot_id, user_id, scenario, step_index,
          provider_id, profile_id, model, api_format, status, error_category,
          prompt_assembly_ms, first_event_ms, first_event_kind, first_visible_text_ms,
          ttft_ms, reasoning_ms, generation_ms, tool_execution_ms, total_duration_ms,
          retry_count, failover_count,
          input_tokens, output_tokens, reasoning_tokens,
          cache_read_tokens, cache_write_tokens, cache_reported, cache_read_reported, cache_write_reported, cache_hit_rate,
          prefix_status, block_fingerprints_json, changed_blocks_json,
          attribution_facts_json, attribution_hypotheses_json, host_version, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sanitizeOptStr(entry.turnId, 80) ?? 'unknown',
        sanitizeOptStr(entry.requestId, 80) ?? 'unknown',
        sanitizeOptStr(entry.agentId, 80) ?? 'unknown',
        sanitizeOptStr(entry.botId, 80) ?? 'unknown',
        sanitizeOptStr(entry.userId, 80) ?? 'unknown',
        sanitizeOptStr(entry.scenario, 64),
        Math.max(0, Math.floor(entry.stepIndex)),
        sanitizeOptStr(entry.providerId, 80),
        sanitizeOptStr(entry.profileId, 80),
        sanitizeOptStr(entry.model, 120),
        sanitizeOptStr(entry.apiFormat, 48),
        entry.status,
        sanitizeOptStr(entry.errorCategory, 64),
        nullableFiniteInt(entry.promptAssemblyMs),
        nullableFiniteInt(entry.firstEventMs),
        sanitizeOptStr(entry.firstEventKind, 32),
        nullableFiniteInt(entry.firstVisibleTextMs),
        nullableFiniteInt(entry.ttftMs),
        nullableFiniteInt(entry.reasoningMs),
        nullableFiniteInt(entry.generationMs),
        nullableFiniteInt(entry.toolExecutionMs),
        nullableFiniteInt(entry.totalDurationMs),
        Math.max(0, Math.floor(entry.retryCount)),
        Math.max(0, Math.floor(entry.failoverCount)),
        inputTokens,
        nullableFiniteInt(entry.outputTokens),
        nullableFiniteInt(entry.reasoningTokens),
        effReadTokens,
        effWriteTokens,
        cacheReportedInt,
        cacheReadReportedInt,
        cacheWriteReportedInt,
        effHitRate,
        sanitizeOptStr(entry.prefixStatus, 48),
        JSON.stringify(sanitizeJsonValue(entry.blockFingerprints ?? {})),
        JSON.stringify(sanitizeJsonValue(entry.changedBlocks ?? [])),
        JSON.stringify(sanitizeJsonValue(entry.attributionFacts ?? {})),
        JSON.stringify(sanitizeJsonValue(entry.attributionHypotheses ?? [])),
        sanitizeOptStr(entry.hostVersion, 48),
        createdAtMs,
      );
    return id;
  } catch {
    return null;
  }
}

export interface MetricStatsSummary {
  recorded: number;
  coverage: number | null;
  avgMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

function summarizeLatencySamples(samples: number[], totalCount: number): MetricStatsSummary {
  const coverage = totalCount > 0 ? samples.length / totalCount : null;
  if (samples.length === 0) {
    return {
      recorded: 0,
      coverage,
      avgMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
    };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
  return {
    recorded: sorted.length,
    coverage,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: at(0.5),
    p90Ms: at(0.9),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
  };
}

function nullableAvg(samples: number[]): number | null {
  if (samples.length === 0) return null;
  return Math.round(samples.reduce((s, v) => s + v, 0) / samples.length);
}

export interface TurnDiagnosticRecordView {
  id: string;
  turnId: string;
  requestId: string;
  agentId: string;
  botId: string;
  scenario: string | null;
  stepIndex: number;
  providerId: string | null;
  profileId: string | null;
  model: string | null;
  apiFormat: string | null;
  status: TurnDiagnosticStatus;
  errorCategory: string | null;
  stagesMs: {
    promptAssemblyMs: number | null;
    firstEventMs: number | null;
    firstEventKind: string | null;
    firstVisibleTextMs: number | null;
    ttftMs: number | null;
    reasoningMs: number | null;
    generationMs: number | null;
    toolExecutionMs: number | null;
    totalDurationMs: number | null;
  };
  retryCount: number;
  failoverCount: number;
  tokens: {
    input: number | null;
    output: number | null;
    reasoning: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    cacheReported: boolean | null;
    cacheReadReported: boolean | null;
    cacheWriteReported: boolean | null;
    cacheHitRate: number | null;
  };
  prefixStatus: string | null;
  blockFingerprints: Record<string, unknown>;
  changedBlocks: string[];
  attribution: {
    facts: Record<string, unknown>;
    hypotheses: PrefixAttributionHypothesis[];
  };
  hostVersion: string | null;
  createdAtMs: number;
}

export function queryTurnDiagnostics(
  db: HostDatabase,
  params: {
    agentId?: string;
    userId?: string;
    scenario?: string | null;
    allowedScenarios?: readonly string[] | null;
    model?: string;
    providerId?: string;
    hostVersion?: string;
    sinceMs?: number;
    untilMs?: number;
    limit?: number;
  },
) {
  if (!hasTurnDiagnosticsTable(db)) {
    return {
      ok: true,
      missingDataSemantics: 'null_preserved_never_zero' as const,
      totalSteps: 0,
      turnCount: 0,
      okSteps: 0,
      errorSteps: 0,
      cancelledSteps: 0,
      preemptedSteps: 0,
      firstEvent: summarizeLatencySamples([], 0),
      firstVisibleText: summarizeLatencySamples([], 0),
      ttft: summarizeLatencySamples([], 0),
      totalDuration: summarizeLatencySamples([], 0),
      stagesAvgMs: {
        promptAssemblyMs: null,
        firstEventMs: null,
        firstVisibleTextMs: null,
        ttftMs: null,
        reasoningMs: null,
        generationMs: null,
        toolExecutionMs: null,
        totalDurationMs: null,
      },
      cache: {
        reportedCount: 0,
        readReportedCount: 0,
        writeReportedCount: 0,
        hitRateSampleCount: 0,
        coverage: null as number | null,
        readCoverage: null as number | null,
        writeCoverage: null as number | null,
        hitRateCoverage: null as number | null,
        avgHitRate: null as number | null,
        weightedHitRate: null as number | null,
        stepAvgHitRate: null as number | null,
        totalCacheReadTokens: null as number | null,
        totalCacheWriteTokens: null as number | null,
        totalInputTokens: null as number | null,
        totalReadReportedInputTokens: null as number | null,
        prefixStatusCounts: {} as Record<string, number>,
        changedBlockCounts: {} as Record<string, number>,
      },
      hypothesesCounts: {} as Record<string, number>,
      steps: [] as TurnDiagnosticRecordView[],
    };
  }

  const clauses: string[] = [];
  const bind: unknown[] = [];

  if (params.agentId) {
    clauses.push('agent_id = ?');
    bind.push(params.agentId);
  }
  if (params.userId) {
    clauses.push('user_id = ?');
    bind.push(params.userId);
  }
  if (params.scenario) {
    clauses.push('scenario = ?');
    bind.push(params.scenario);
  } else if (Array.isArray(params.allowedScenarios) && params.allowedScenarios.length > 0) {
    const placeholders = params.allowedScenarios.map(() => '?').join(', ');
    clauses.push(`scenario IN (${placeholders})`);
    bind.push(...params.allowedScenarios);
  }
  if (params.model) {
    clauses.push('model = ?');
    bind.push(params.model);
  }
  if (params.providerId) {
    clauses.push('provider_id = ?');
    bind.push(params.providerId);
  }
  if (params.hostVersion) {
    clauses.push('host_version = ?');
    bind.push(params.hostVersion);
  }
  if (typeof params.sinceMs === 'number' && Number.isFinite(params.sinceMs)) {
    clauses.push('created_at_ms >= ?');
    bind.push(Math.floor(params.sinceMs));
  }
  if (typeof params.untilMs === 'number' && Number.isFinite(params.untilMs)) {
    clauses.push('created_at_ms <= ?');
    bind.push(Math.floor(params.untilMs));
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const sql = `SELECT * FROM turn_diagnostics ${whereSql} ORDER BY created_at_ms DESC, step_index DESC LIMIT 2000`;
  const rows = db.db.prepare(sql).all(...bind) as Record<string, unknown>[];

  const turnIds = new Set<string>();
  let okSteps = 0;
  let errorSteps = 0;
  let cancelledSteps = 0;
  let preemptedSteps = 0;

  const firstEventSamples: number[] = [];
  const firstVisibleSamples: number[] = [];
  const ttftSamples: number[] = [];
  const totalDurSamples: number[] = [];
  const promptSamples: number[] = [];
  const reasoningSamples: number[] = [];
  const generationSamples: number[] = [];
  const toolExecSamples: number[] = [];

  let cacheReadReportedCount = 0;
  let cacheWriteReportedCount = 0;
  let hitRateSampleCount = 0;
  let cacheReadSum = 0;
  let hasCacheReadSum = false;
  let cacheWriteSum = 0;
  let hasCacheWriteSum = false;
  let weightedCacheReadSum = 0;
  let weightedReadInputSum = 0;
  let inputSum = 0;
  let hasInputSum = false;
  const hitRates: number[] = [];

  const prefixStatusCounts: Record<string, number> = {};
  const changedBlockCounts: Record<string, number> = {};
  const hypothesesCounts: Record<string, number> = {};

  const cap = Math.max(0, Math.min(200, Math.floor(params.limit ?? 50)));
  const steps: TurnDiagnosticRecordView[] = [];

  for (const r of rows) {
    turnIds.add(String(r.turn_id));
    const status = String(r.status || 'ok') as TurnDiagnosticStatus;
    if (status === 'ok') okSteps++;
    else if (status === 'error') errorSteps++;
    else if (status === 'cancelled') cancelledSteps++;
    else if (status === 'preempted') preemptedSteps++;

    const promptAssemblyMs = nullableFiniteInt(r.prompt_assembly_ms);
    const firstEventMs = nullableFiniteInt(r.first_event_ms);
    const firstVisibleTextMs = nullableFiniteInt(r.first_visible_text_ms);
    const ttftMs = nullableFiniteInt(r.ttft_ms);
    const reasoningMs = nullableFiniteInt(r.reasoning_ms);
    const generationMs = nullableFiniteInt(r.generation_ms);
    const toolExecutionMs = nullableFiniteInt(r.tool_execution_ms);
    const totalDurationMs = nullableFiniteInt(r.total_duration_ms);

    if (promptAssemblyMs !== null) promptSamples.push(promptAssemblyMs);
    if (firstEventMs !== null) firstEventSamples.push(firstEventMs);
    if (firstVisibleTextMs !== null) firstVisibleSamples.push(firstVisibleTextMs);
    if (ttftMs !== null) ttftSamples.push(ttftMs);
    if (reasoningMs !== null) reasoningSamples.push(reasoningMs);
    if (generationMs !== null) generationSamples.push(generationMs);
    if (toolExecutionMs !== null) toolExecSamples.push(toolExecutionMs);
    if (totalDurationMs !== null) totalDurSamples.push(totalDurationMs);

    const inputTokens = nullableFiniteInt(r.input_tokens);
    const outputTokens = nullableFiniteInt(r.output_tokens);
    const reasoningTokens = nullableFiniteInt(r.reasoning_tokens);
    const rawCacheReadTokens = nullableFiniteInt(r.cache_read_tokens);
    const rawCacheWriteTokens = nullableFiniteInt(r.cache_write_tokens);
    const { cacheReadReported, cacheWriteReported } = resolveCacheFlagsFromRow(
      r,
      rawCacheReadTokens,
      rawCacheWriteTokens,
    );
    const cacheReadTokens = cacheReadReported === true ? rawCacheReadTokens : null;
    const cacheWriteTokens = cacheWriteReported === true ? rawCacheWriteTokens : null;
    const cacheHitRate =
      cacheReadReported === true && cacheReadTokens !== null && inputTokens !== null && inputTokens > 0
        ? (nullableFiniteFloat(r.cache_hit_rate) ?? computeValidHitRate(true, cacheReadTokens, inputTokens))
        : null;

    if (cacheReadReported === true) {
      cacheReadReportedCount++;
      if (cacheReadTokens !== null) {
        cacheReadSum += cacheReadTokens;
        hasCacheReadSum = true;
        if (inputTokens !== null && inputTokens > 0) {
          hitRateSampleCount++;
          weightedCacheReadSum += Math.min(inputTokens, cacheReadTokens);
          weightedReadInputSum += inputTokens;
        }
      }
      if (cacheHitRate !== null) {
        hitRates.push(cacheHitRate);
      }
    }
    if (cacheWriteReported === true) {
      cacheWriteReportedCount++;
      if (cacheWriteTokens !== null) {
        cacheWriteSum += cacheWriteTokens;
        hasCacheWriteSum = true;
      }
    }
    if (inputTokens !== null) {
      inputSum += inputTokens;
      hasInputSum = true;
    }

    const prefixStatus = r.prefix_status ? String(r.prefix_status) : null;
    if (prefixStatus) {
      prefixStatusCounts[prefixStatus] = (prefixStatusCounts[prefixStatus] ?? 0) + 1;
    }

    const changedBlocks = safeJsonParse<string[]>(String(r.changed_blocks_json ?? '[]'), []);
    for (const blk of changedBlocks) {
      changedBlockCounts[blk] = (changedBlockCounts[blk] ?? 0) + 1;
    }

    const hypotheses = safeJsonParse<PrefixAttributionHypothesis[]>(
      String(r.attribution_hypotheses_json ?? '[]'),
      [],
    );
    for (const h of hypotheses) {
      if (h && typeof h.code === 'string') {
        hypothesesCounts[h.code] = (hypothesesCounts[h.code] ?? 0) + 1;
      }
    }

    if (steps.length < cap) {
      steps.push({
        id: String(r.id),
        turnId: String(r.turn_id),
        requestId: String(r.request_id),
        agentId: String(r.agent_id),
        botId: String(r.bot_id),
        scenario: r.scenario ? String(r.scenario) : null,
        stepIndex: Number(r.step_index ?? 0),
        providerId: r.provider_id ? String(r.provider_id) : null,
        profileId: r.profile_id ? String(r.profile_id) : null,
        model: r.model ? String(r.model) : null,
        apiFormat: r.api_format ? String(r.api_format) : null,
        status,
        errorCategory: r.error_category ? String(r.error_category) : null,
        stagesMs: {
          promptAssemblyMs,
          firstEventMs,
          firstEventKind: r.first_event_kind ? String(r.first_event_kind) : null,
          firstVisibleTextMs,
          ttftMs,
          reasoningMs,
          generationMs,
          toolExecutionMs,
          totalDurationMs,
        },
        retryCount: Number(r.retry_count ?? 0),
        failoverCount: Number(r.failover_count ?? 0),
        tokens: {
          input: inputTokens,
          output: outputTokens,
          reasoning: reasoningTokens,
          cacheRead: cacheReadTokens,
          cacheWrite: cacheWriteTokens,
          cacheReported: cacheReadReported,
          cacheReadReported,
          cacheWriteReported,
          cacheHitRate,
        },
        prefixStatus,
        blockFingerprints: safeJsonParse<Record<string, unknown>>(
          String(r.block_fingerprints_json ?? '{}'),
          {},
        ),
        changedBlocks,
        attribution: {
          facts: safeJsonParse<Record<string, unknown>>(
            String(r.attribution_facts_json ?? '{}'),
            {},
          ),
          hypotheses,
        },
        hostVersion: r.host_version ? String(r.host_version) : null,
        createdAtMs: Number(r.created_at_ms),
      });
    }
  }

  const totalSteps = rows.length;
  const weightedHitRate =
    weightedReadInputSum > 0
      ? Math.round((weightedCacheReadSum / weightedReadInputSum) * 1000) / 1000
      : null;
  const stepAvgHitRate =
    hitRates.length > 0
      ? Math.round((hitRates.reduce((s, v) => s + v, 0) / hitRates.length) * 1000) / 1000
      : null;
  return {
    ok: true,
    missingDataSemantics: 'null_preserved_never_zero' as const,
    totalSteps,
    turnCount: turnIds.size,
    okSteps,
    errorSteps,
    cancelledSteps,
    preemptedSteps,
    firstEvent: summarizeLatencySamples(firstEventSamples, totalSteps),
    firstVisibleText: summarizeLatencySamples(firstVisibleSamples, totalSteps),
    ttft: summarizeLatencySamples(ttftSamples, totalSteps),
    totalDuration: summarizeLatencySamples(totalDurSamples, totalSteps),
    stagesAvgMs: {
      promptAssemblyMs: nullableAvg(promptSamples),
      firstEventMs: nullableAvg(firstEventSamples),
      firstVisibleTextMs: nullableAvg(firstVisibleSamples),
      ttftMs: nullableAvg(ttftSamples),
      reasoningMs: nullableAvg(reasoningSamples),
      generationMs: nullableAvg(generationSamples),
      toolExecutionMs: nullableAvg(toolExecSamples),
      totalDurationMs: nullableAvg(totalDurSamples),
    },
    cache: {
      reportedCount: cacheReadReportedCount,
      readReportedCount: cacheReadReportedCount,
      writeReportedCount: cacheWriteReportedCount,
      hitRateSampleCount,
      coverage: totalSteps > 0 ? cacheReadReportedCount / totalSteps : null,
      readCoverage: totalSteps > 0 ? cacheReadReportedCount / totalSteps : null,
      writeCoverage: totalSteps > 0 ? cacheWriteReportedCount / totalSteps : null,
      hitRateCoverage: totalSteps > 0 ? hitRateSampleCount / totalSteps : null,
      avgHitRate: weightedHitRate,
      weightedHitRate,
      stepAvgHitRate,
      totalCacheReadTokens: hasCacheReadSum ? cacheReadSum : null,
      totalCacheWriteTokens: hasCacheWriteSum ? cacheWriteSum : null,
      totalInputTokens: hasInputSum ? inputSum : null,
      totalReadReportedInputTokens: hitRateSampleCount > 0 ? weightedReadInputSum : null,
      prefixStatusCounts,
      changedBlockCounts,
    },
    hypothesesCounts,
    steps,
  };
}

export interface HostVersionDistributionEntry {
  hostVersion: string;
  stepCount: number;
  turnCount: number;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
}

export function queryHostVersionDistribution(
  db: HostDatabase,
): HostVersionDistributionEntry[] {
  if (!hasTurnDiagnosticsTable(db)) return [];
  const rows = db.db
    .prepare(
      `SELECT host_version, COUNT(*) AS step_count, COUNT(DISTINCT turn_id) AS turn_count,
              MIN(created_at_ms) AS first_seen_ms, MAX(created_at_ms) AS last_seen_ms
       FROM turn_diagnostics
       WHERE host_version IS NOT NULL AND TRIM(host_version) != ''
       GROUP BY host_version
       ORDER BY last_seen_ms DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    hostVersion: String(r.host_version),
    stepCount: Number(r.step_count ?? 0),
    turnCount: Number(r.turn_count ?? 0),
    firstSeenAtMs: Number(r.first_seen_ms ?? 0),
    lastSeenAtMs: Number(r.last_seen_ms ?? 0),
  }));
}

export interface TurnVersionComparisonCell {
  scenario: string;
  model: string;
  base: {
    steps: number;
    ttftP50Ms: number | null;
    ttftP95Ms: number | null;
    firstEventP50Ms: number | null;
    firstVisibleP50Ms: number | null;
    totalP50Ms: number | null;
    cacheHitRate: number | null;
    cacheCoverage: number | null;
    errorRate: number | null;
  };
  candidate: {
    steps: number;
    ttftP50Ms: number | null;
    ttftP95Ms: number | null;
    firstEventP50Ms: number | null;
    firstVisibleP50Ms: number | null;
    totalP50Ms: number | null;
    cacheHitRate: number | null;
    cacheCoverage: number | null;
    errorRate: number | null;
  };
  ttftP50DeltaMs: number | null;
  cacheHitRateDelta: number | null;
  errorRateDelta: number | null;
  regression: boolean;
}

function summarizeGroupStats(rows: Array<Record<string, unknown>>) {
  const ttft: number[] = [];
  const fe: number[] = [];
  const fv: number[] = [];
  const tot: number[] = [];
  let cacheReadReported = 0;
  let cacheWriteReported = 0;
  let weightedRead = 0;
  let weightedInput = 0;
  let errorCount = 0;
  for (const r of rows) {
    if (String(r.status || 'ok') === 'error') errorCount++;
    const tv = nullableFiniteInt(r.ttft_ms);
    if (tv !== null) ttft.push(tv);
    const fev = nullableFiniteInt(r.first_event_ms);
    if (fev !== null) fe.push(fev);
    const fvv = nullableFiniteInt(r.first_visible_text_ms);
    if (fvv !== null) fv.push(fvv);
    const totv = nullableFiniteInt(r.total_duration_ms);
    if (totv !== null) tot.push(totv);
    const inputTokens = nullableFiniteInt(r.input_tokens);
    const rawRead = nullableFiniteInt(r.cache_read_tokens);
    const rawWrite = nullableFiniteInt(r.cache_write_tokens);
    const { cacheReadReported: rr, cacheWriteReported: wr } = resolveCacheFlagsFromRow(r, rawRead, rawWrite);
    if (rr === true) {
      cacheReadReported++;
      if (rawRead !== null && inputTokens !== null && inputTokens > 0) {
        weightedRead += Math.min(inputTokens, rawRead);
        weightedInput += inputTokens;
      }
    }
    if (wr === true) {
      cacheWriteReported++;
    }
  }
  const n = rows.length;
  return {
    steps: n,
    ttftP50Ms: summarizeLatencySamples(ttft, n).p50Ms,
    ttftP95Ms: summarizeLatencySamples(ttft, n).p95Ms,
    firstEventP50Ms: summarizeLatencySamples(fe, n).p50Ms,
    firstVisibleP50Ms: summarizeLatencySamples(fv, n).p50Ms,
    totalP50Ms: summarizeLatencySamples(tot, n).p50Ms,
    cacheHitRate:
      weightedInput > 0
        ? Math.round((weightedRead / weightedInput) * 1000) / 1000
        : null,
    cacheCoverage: n > 0 ? cacheReadReported / n : null,
    cacheWriteCoverage: n > 0 ? cacheWriteReported / n : null,
    errorRate: n > 0 ? Math.round((errorCount / n) * 1000) / 1000 : null,
  };
}

export function compareTurnDiagnosticsVersions(
  db: HostDatabase,
  params: {
    baselineVersion: string;
    hostVersion: string;
    scenario?: string;
  },
): TurnVersionComparisonCell[] {
  if (!hasTurnDiagnosticsTable(db)) return [];
  const clauses = ['host_version IN (?, ?)'];
  const bind: unknown[] = [params.baselineVersion, params.hostVersion];
  if (params.scenario) {
    clauses.push('scenario = ?');
    bind.push(params.scenario);
  }
  const rows = db.db
    .prepare(
      `SELECT host_version, scenario, model, status, ttft_ms, first_event_ms,
              first_visible_text_ms, total_duration_ms,
              input_tokens, cache_read_tokens, cache_write_tokens,
              cache_reported, cache_read_reported, cache_write_reported, cache_hit_rate
       FROM turn_diagnostics
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at_ms DESC
       LIMIT 4000`,
    )
    .all(...bind) as Array<Record<string, unknown>>;

  const buckets = new Map<
    string,
    { scenario: string; model: string; base: Array<Record<string, unknown>>; head: Array<Record<string, unknown>> }
  >();
  for (const r of rows) {
    const scenario = r.scenario ? String(r.scenario) : 'chat';
    const model = r.model ? String(r.model) : 'unknown';
    const key = `${scenario}\0${model}`;
    let entry = buckets.get(key);
    if (!entry) {
      entry = { scenario, model, base: [], head: [] };
      buckets.set(key, entry);
    }
    const ver = String(r.host_version);
    if (ver === params.baselineVersion) entry.base.push(r);
    else if (ver === params.hostVersion) entry.head.push(r);
  }

  const cells: TurnVersionComparisonCell[] = [];
  for (const entry of buckets.values()) {
    if (entry.base.length === 0 || entry.head.length === 0) continue;
    const base = summarizeGroupStats(entry.base);
    const candidate = summarizeGroupStats(entry.head);
    const ttftP50DeltaMs =
      base.ttftP50Ms !== null && candidate.ttftP50Ms !== null
        ? candidate.ttftP50Ms - base.ttftP50Ms
        : null;
    const cacheHitRateDelta =
      base.cacheHitRate !== null && candidate.cacheHitRate !== null
        ? Math.round((candidate.cacheHitRate - base.cacheHitRate) * 1000) / 1000
        : null;
    const errorRateDelta =
      base.errorRate !== null && candidate.errorRate !== null
        ? Math.round((candidate.errorRate - base.errorRate) * 1000) / 1000
        : null;
    const ttftRegressed =
      ttftP50DeltaMs !== null && base.ttftP50Ms !== null && ttftP50DeltaMs > Math.max(50, base.ttftP50Ms * 0.25);
    const errRegressed = errorRateDelta !== null && errorRateDelta >= 0.1;
    const cacheRegressed = cacheHitRateDelta !== null && cacheHitRateDelta <= -0.2;
    cells.push({
      scenario: entry.scenario,
      model: entry.model,
      base,
      candidate,
      ttftP50DeltaMs,
      cacheHitRateDelta,
      errorRateDelta,
      regression: ttftRegressed || errRegressed || cacheRegressed,
    });
  }
  return cells;
}
