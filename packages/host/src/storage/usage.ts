import type { ModelPricingPerMillion } from '@rokbot/protocol';
import { computeUsageCostUsd, resolveModelPricing } from '../kernel/model-pricing.js';
import type { HostDatabase, UserRole } from './db.js';

export type UsagePriceResolver = (
  model: string,
  providerId?: string,
  profileId?: string,
) => ModelPricingPerMillion | null | undefined;

export type UsageExecutionRole = 'main' | 'worker' | 'decision' | 'compaction' | 'other';

export function resolveUsageRole(kind: string): UsageExecutionRole {
  const k = (kind || 'chat').trim().toLowerCase();
  if (
    k === 'chat' ||
    k === 'voice' ||
    k === 'voice-call' ||
    k === 'voice_call' ||
    k === 'proactive' ||
    k === 'automation' ||
    k === 'routine' ||
    k === 'cron'
  ) {
    return 'main';
  }
  if (k === 'subagent' || k === 'worker' || k === 'acp') {
    return 'worker';
  }
  if (
    k === 'decision' ||
    k === 'classifier' ||
    k === 'routing' ||
    k === 'sidecar' ||
    k === 'review' ||
    k === 'suggestions' ||
    k === 'suggestion' ||
    k === 'completion' ||
    k === 'autocomplete' ||
    k === 'title'
  ) {
    return 'decision';
  }
  if (k === 'compaction' || k === 'compact' || k === 'summary' || k === 'memory') {
    return 'compaction';
  }
  return 'other';
}

const USAGE_ROLE_META: Record<UsageExecutionRole, { zh: string; en: string }> = {
  main: { zh: '前台主线程', en: 'Main Thread' },
  worker: { zh: '工作子线程', en: 'Workers' },
  decision: { zh: '决策与旁路', en: 'Decision & Sidecar' },
  compaction: { zh: '压缩与摘要', en: 'Compaction & Memory' },
  other: { zh: '其他', en: 'Other' },
};

interface UsageRow {
  id: string;
  userId: string;
  agentId: string;
  subagentId: string | null;
  providerId: string;
  profileId: string;
  model: string;
  kind: string;
  scenario: string | null;
  role: UsageExecutionRole;
  status: string;
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  reasoning: number;
  latencyMs: number | null;
  ttftMs: number | null;
  generationMs: number | null;
  costUsd: number | null;
  createdAtMs: number;
}

function tableHasColumn(db: HostDatabase, table: string, column: string): boolean {
  try {
    const cols = db.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    return cols.some((c) => c.name === column);
  } catch {
    return false;
  }
}

const FORMATTER_CACHE_LIMIT = 128;
const formatterCache = new Map<string, Intl.DateTimeFormat | null>();

function getFormatter(tz: string, mode: 'date' | 'hour'): Intl.DateTimeFormat | null {
  const key = `${tz}\0${mode}`;
  if (formatterCache.has(key)) {
    return formatterCache.get(key) ?? null;
  }
  let fmt: Intl.DateTimeFormat | null = null;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(mode === 'hour' ? { hour: '2-digit', hour12: false } : {}),
    });
  } catch {
    fmt = null;
  }
  if (formatterCache.size >= FORMATTER_CACHE_LIMIT) {
    formatterCache.clear();
  }
  formatterCache.set(key, fmt);
  return fmt;
}

function formatInTz(ms: number, tz: string, mode: 'date' | 'hour'): string {
  try {
    const fmt = getFormatter(tz, mode);
    if (!fmt) throw new RangeError(`Invalid time zone: ${tz}`);
    let year = '';
    let month = '';
    let day = '';
    let hour = '';
    for (const part of fmt.formatToParts(new Date(ms))) {
      if (part.type === 'year') year = part.value;
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
      else if (part.type === 'hour') hour = part.value;
    }
    const date = `${year}-${month}-${day}`;
    if (mode === 'date') return date;
    const hr = hour === '24' ? '00' : hour || '00';
    return `${date}T${hr}`;
  } catch {
    const iso = new Date(ms).toISOString();
    return mode === 'date' ? iso.slice(0, 10) : iso.slice(0, 13);
  }
}

function forEachUsageRow(
  db: HostDatabase,
  userId: string,
  role: UserRole,
  sinceMs: number,
  untilMs: number | null,
  resolvePrice: UsagePriceResolver | undefined,
  visitor: (row: UsageRow) => void,
): void {
  const isAdmin = role === 'admin';
  const eFilters = [
    ...(isAdmin ? [] : ['e.user_id = ?']),
    'e.created_at_ms >= ?',
    ...(untilMs !== null ? ['e.created_at_ms <= ?'] : []),
  ];
  const eParams: unknown[] = [
    sinceMs,
    ...(isAdmin ? [] : [userId]),
    sinceMs,
    ...(untilMs !== null ? [untilMs] : []),
  ];
  const hasLedgerScenario = tableHasColumn(db, 'usage_ledger', 'scenario');
  const eventSql = `SELECT e.*,
      l.id AS l_id,
      l.ttft_ms AS l_ttft_ms,
      l.generation_ms AS l_generation_ms,
      l.input_tokens AS l_input_tokens,
      l.output_tokens AS l_output_tokens,
      l.cache_read_tokens AS l_cache_read_tokens,
      l.cache_write_tokens AS l_cache_write_tokens,
      l.model AS l_model,
      l.provider_id AS l_provider_id,
      l.profile_id AS l_profile_id${hasLedgerScenario ? ',\n      l.scenario AS l_scenario' : ''}
    FROM token_usage_events e
    LEFT JOIN usage_ledger l
      ON l.id = e.id
      AND l.created_at_ms >= ?${isAdmin ? '' : ' AND l.user_id = e.user_id'}
    WHERE ${eFilters.join(' AND ')}
    ORDER BY e.created_at_ms DESC`;

  const lFilters = [
    ...(isAdmin ? [] : ['l.user_id = ?']),
    'l.created_at_ms >= ?',
    ...(untilMs !== null ? ['l.created_at_ms <= ?'] : []),
  ];
  const lParams: unknown[] = [
    ...(isAdmin ? [] : [userId]),
    sinceMs,
    ...(untilMs !== null ? [untilMs] : []),
    ...(isAdmin ? [] : [userId]),
    sinceMs,
  ];
  const ledgerSql = `SELECT l.*
    FROM usage_ledger l
    WHERE ${lFilters.join(' AND ')}
      AND NOT EXISTS (
        SELECT 1 FROM token_usage_events e
        WHERE e.id = l.id AND ${isAdmin ? '' : 'e.user_id = ? AND '}e.created_at_ms >= ?
      )
    ORDER BY l.created_at_ms DESC`;

  const priceLookup: UsagePriceResolver =
    resolvePrice ?? ((model, providerId) => resolveModelPricing(model, { dataDir: db.dataDir, providerId }));
  const priceCache = new Map<string, ModelPricingPerMillion | null | undefined>();
  const cachedPriceLookup: UsagePriceResolver = (model, providerId, profileId) => {
    const key = `${providerId ?? ''}\0${profileId ?? ''}\0${model}`;
    if (priceCache.has(key)) return priceCache.get(key);
    const pricing = priceLookup(model, providerId, profileId);
    priceCache.set(key, pricing);
    return pricing;
  };

  const mapEventRow = (r: Record<string, unknown>): UsageRow => {
    const input = Number(r.input_tokens ?? 0);
    const output = Number(r.output_tokens ?? 0);
    const cached = Number(r.cached_tokens ?? 0);
    const cacheWrite = 0;
    const model = String(r.model || 'unknown');
    const providerId = String(r.provider_id);
    const profileId = String(r.profile_id);
    const storedCost = r.cost_usd !== null && r.cost_usd !== undefined ? Number(r.cost_usd) : null;
    let costUsd =
      storedCost !== null && Number.isFinite(storedCost)
        ? storedCost
        : computeUsageCostUsd(
            { inputTokens: input, outputTokens: output, cachedTokens: cached, cacheWriteTokens: cacheWrite },
            cachedPriceLookup(model, providerId, profileId),
          );
    let ttftMs = r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null;
    let generationMs = r.generation_ms !== null && r.generation_ms !== undefined ? Number(r.generation_ms) : null;
    if (r.l_id !== null && r.l_id !== undefined) {
      if (ttftMs === null && r.l_ttft_ms !== null && r.l_ttft_ms !== undefined) {
        ttftMs = Number(r.l_ttft_ms);
      }
      if (generationMs === null && r.l_generation_ms !== null && r.l_generation_ms !== undefined) {
        generationMs = Number(r.l_generation_ms);
      }
      if (costUsd === null) {
        const ledgerCost = computeUsageCostUsd(
          {
            inputTokens: Number(r.l_input_tokens ?? 0),
            outputTokens: Number(r.l_output_tokens ?? 0),
            cachedTokens: Number(r.l_cache_read_tokens ?? 0),
            cacheWriteTokens: Number(r.l_cache_write_tokens ?? 0),
          },
          cachedPriceLookup(
            String(r.l_model || 'unknown'),
            String(r.l_provider_id),
            String(r.l_profile_id),
          ),
        );
        if (ledgerCost !== null) costUsd = ledgerCost;
      }
    }
    const kind = String(r.kind || 'chat');
    const scenario =
      typeof r.scenario === 'string' && r.scenario.trim()
        ? r.scenario.trim()
        : typeof r.l_scenario === 'string' && r.l_scenario.trim()
          ? r.l_scenario.trim()
          : null;
    return {
      id: String(r.id),
      userId: String(r.user_id),
      agentId: String(r.agent_id),
      subagentId: r.subagent_id ? String(r.subagent_id) : null,
      providerId,
      profileId,
      model,
      kind,
      scenario,
      role: resolveUsageRole(kind),
      status: String(r.status || 'ok'),
      input,
      output,
      cached,
      cacheWrite,
      reasoning: Number(r.reasoning_tokens ?? 0),
      latencyMs: r.latency_ms !== null && r.latency_ms !== undefined ? Number(r.latency_ms) : null,
      ttftMs,
      generationMs,
      costUsd,
      createdAtMs: Number(r.created_at_ms),
    };
  };

  const mapLedgerRow = (r: Record<string, unknown>): UsageRow => {
    const input = Number(r.input_tokens ?? 0);
    const output = Number(r.output_tokens ?? 0);
    const cached = Number(r.cache_read_tokens ?? 0);
    const cacheWrite = Number(r.cache_write_tokens ?? 0);
    const model = String(r.model || 'unknown');
    const providerId = String(r.provider_id);
    const profileId = String(r.profile_id);
    const costUsd = computeUsageCostUsd(
      { inputTokens: input, outputTokens: output, cachedTokens: cached, cacheWriteTokens: cacheWrite },
      cachedPriceLookup(model, providerId, profileId),
    );
    const kind = String(r.kind || 'chat');
    const scenario = typeof r.scenario === 'string' && r.scenario.trim() ? r.scenario.trim() : null;
    return {
      id: String(r.id),
      userId: String(r.user_id),
      agentId: String(r.agent_id),
      subagentId: r.subagent_id ? String(r.subagent_id) : null,
      providerId,
      profileId,
      model,
      kind,
      scenario,
      role: resolveUsageRole(kind),
      status: String(r.status || 'ok'),
      input,
      output,
      cached,
      cacheWrite,
      reasoning: Number(r.reasoning_tokens ?? 0),
      latencyMs: null,
      ttftMs: r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      generationMs: r.generation_ms !== null && r.generation_ms !== undefined ? Number(r.generation_ms) : null,
      costUsd,
      createdAtMs: Number(r.created_at_ms),
    };
  };

  const eventIter = db.db.prepare(eventSql).iterate(...eParams) as IterableIterator<Record<string, unknown>>;
  const ledgerIter = db.db.prepare(ledgerSql).iterate(...lParams) as IterableIterator<Record<string, unknown>>;
  try {
    let ev = eventIter.next();
    let led = ledgerIter.next();
    while (!ev.done || !led.done) {
      if (!ev.done && (led.done || Number(ev.value.created_at_ms) >= Number(led.value.created_at_ms))) {
        visitor(mapEventRow(ev.value));
        ev = eventIter.next();
      } else if (!led.done) {
        visitor(mapLedgerRow(led.value));
        led = ledgerIter.next();
      }
    }
  } finally {
    eventIter.return?.();
    ledgerIter.return?.();
  }
}

/**
 * Resolves the effective generation duration in ms for throughput calculation.
 * Rejects implausibly short generation durations (`< max(50, 0.05 * latencyMs)`),
 * such as buffered-reasoning turns where visible text arrives in a single final batch,
 * falling back to end-to-end `latencyMs` (or `null` when unavailable).
 */
export function effectiveGenerationMs(r: {
  generationMs: number | null;
  latencyMs: number | null;
}): number | null {
  const latency =
    r.latencyMs !== null && Number.isFinite(r.latencyMs) && r.latencyMs > 0 ? r.latencyMs : null;
  if (r.generationMs !== null && Number.isFinite(r.generationMs) && r.generationMs > 0) {
    const minValidGenMs = latency !== null ? Math.max(50, 0.05 * latency) : 50;
    if (r.generationMs < minValidGenMs) {
      return latency;
    }
    return r.generationMs;
  }
  return latency;
}

/**
 * Visible output tokens excluding reasoning tokens (which arrive prior to
 * first-visible-text TTFT and are excluded from `generationMs`).
 */
export function effectiveOutputTokens(r: { output: number; reasoning: number }): number {
  const output = Number.isFinite(r.output) ? Math.max(0, r.output) : 0;
  const reasoning = Number.isFinite(r.reasoning) ? Math.max(0, r.reasoning) : 0;
  return Math.max(0, output - reasoning);
}

function computeTokenSpeeds(
  visibleOutput: number,
  totalTokens: number,
  genMs: number | null,
  outputGenMs: number | null = genMs,
): { outputTokensPerSec: number | null; totalTokensPerSec: number | null } {
  const outSec = outputGenMs !== null && outputGenMs > 0 ? outputGenMs / 1000 : 0;
  const totalSec = genMs !== null && genMs > 0 ? genMs / 1000 : 0;
  return {
    outputTokensPerSec:
      outSec > 0 && visibleOutput > 0 ? Math.round((visibleOutput / outSec) * 10) / 10 : null,
    totalTokensPerSec:
      totalSec > 0 && totalTokens > 0 ? Math.round((totalTokens / totalSec) * 10) / 10 : null,
  };
}

export function summarizeCounts(
  rows: ReadonlyArray<
    Pick<
      UsageRow,
      | 'input'
      | 'output'
      | 'cached'
      | 'cacheWrite'
      | 'reasoning'
      | 'status'
      | 'latencyMs'
      | 'ttftMs'
      | 'generationMs'
      | 'costUsd'
    >
  >,
) {
  const acc = new CountsAccumulator();
  for (const r of rows) {
    acc.add(r);
  }
  return acc.summarize();
}

class CountsAccumulator {
  requests = 0;
  input = 0;
  output = 0;
  cached = 0;
  cacheWrite = 0;
  reasoning = 0;
  failed = 0;
  cancelled = 0;
  durationRecorded = 0;
  durationSum = 0;
  ttftRecorded = 0;
  ttftSum = 0;
  cost = 0;
  costRecorded = 0;
  genMsTotal = 0;
  outputGenMsTotal = 0;
  timedVisibleOutput = 0;
  timedTotalTokens = 0;
  durations: number[] | null;
  ttfts: number[] | null;

  constructor(private readonly trackPercentiles = true) {
    this.durations = trackPercentiles ? [] : null;
    this.ttfts = trackPercentiles ? [] : null;
  }

  add(
    r: Pick<
      UsageRow,
      | 'input'
      | 'output'
      | 'cached'
      | 'cacheWrite'
      | 'reasoning'
      | 'status'
      | 'latencyMs'
      | 'ttftMs'
      | 'generationMs'
      | 'costUsd'
    >,
  ): void {
    this.requests++;
    this.input += r.input;
    this.output += r.output;
    this.cached += r.cached;
    this.cacheWrite += r.cacheWrite;
    this.reasoning += r.reasoning;
    if (r.status === 'error') this.failed++;
    if (r.status === 'cancelled') this.cancelled++;
    if (r.latencyMs !== null && r.latencyMs >= 0) {
      this.durationRecorded++;
      this.durationSum += r.latencyMs;
      if (this.durations) this.durations.push(r.latencyMs);
    }
    if (r.ttftMs !== null && Number.isFinite(r.ttftMs) && r.ttftMs >= 0) {
      this.ttftRecorded++;
      this.ttftSum += r.ttftMs;
      if (this.ttfts) this.ttfts.push(r.ttftMs);
    }
    const effGenMs = effectiveGenerationMs(r);
    if (effGenMs !== null) {
      this.genMsTotal += effGenMs;
      const visibleOutput = effectiveOutputTokens(r);
      if (visibleOutput > 0) {
        this.outputGenMsTotal += effGenMs;
        this.timedVisibleOutput += visibleOutput;
      }
      this.timedTotalTokens += r.input + r.output;
    }
    if (r.costUsd !== null) {
      this.costRecorded++;
      this.cost += r.costUsd;
    }
  }

  summarize() {
    const avgDurationMs =
      this.durationRecorded > 0 ? Math.round(this.durationSum / this.durationRecorded) : null;
    let p50DurationMs: number | null = null;
    let p95DurationMs: number | null = null;
    if (this.durations && this.durations.length > 0) {
      this.durations.sort((a, b) => a - b);
      p50DurationMs = this.durations[Math.floor(this.durations.length * 0.5)]!;
      p95DurationMs = this.durations[Math.min(this.durations.length - 1, Math.floor(this.durations.length * 0.95))]!;
    }
    const avgTtftMs = this.ttftRecorded > 0 ? Math.round(this.ttftSum / this.ttftRecorded) : null;
    // Preserve the existing P50 rank convention. Dimension/bucket accumulators
    // intentionally skip collecting samples, so their percentiles remain null.
    const ttfts = this.ttfts?.sort((a, b) => a - b);
    const ttftAt = (fraction: number) =>
      ttfts?.length ? ttfts[Math.floor(ttfts.length * fraction)]! : null;
    const total = this.input + this.output;
    const { outputTokensPerSec, totalTokensPerSec } = computeTokenSpeeds(
      this.timedVisibleOutput,
      this.timedTotalTokens,
      this.genMsTotal > 0 ? this.genMsTotal : null,
      this.outputGenMsTotal > 0 ? this.outputGenMsTotal : null,
    );

    return {
      requests: this.requests,
      input: this.input,
      output: this.output,
      total,
      cached: this.cached,
      cacheWrite: this.cacheWrite,
      reasoning: this.reasoning,
      totalTokens: total,
      inputTokens: this.input,
      outputTokens: this.output,
      cachedTokens: this.cached,
      // Both usage sources normalize missing cache counters to zero. The
      // residual is an estimate; a zero alone cannot prove provider reporting.
      uncachedInputTokens: Math.max(0, this.input - this.cached),
      cacheReportingCoverage: null,
      failed: this.failed,
      cancelled: this.cancelled,
      statusRecorded: this.requests,
      durationRecorded: this.durationRecorded,
      ttftRecorded: this.ttftRecorded,
      ttftCoverage: this.requests > 0 ? this.ttftRecorded / this.requests : null,
      costRecorded: this.costRecorded,
      avgDurationMs,
      p50DurationMs,
      p95DurationMs,
      avgTtftMs,
      p50TtftMs: ttftAt(0.5),
      p90TtftMs: ttftAt(0.9),
      p95TtftMs: ttftAt(0.95),
      p99TtftMs: ttftAt(0.99),
      outputTokensPerSec,
      totalTokensPerSec,
      failureRate: this.requests > 0 ? this.failed / this.requests : null,
      cacheHitRate: this.input > 0 ? Math.min(1, Math.max(0, this.cached / this.input)) : null,
      cost: this.costRecorded > 0 ? this.cost : null,
    };
  }
}

function addModelCounts(map: Map<string, CountsAccumulator>, r: UsageRow): void {
  let acc = map.get(r.model);
  if (!acc) {
    acc = new CountsAccumulator(false);
    map.set(r.model, acc);
  }
  acc.add(r);
}

function finalizeModelsList(byModel: Map<string, CountsAccumulator>) {
  return [...byModel.entries()]
    .map(([model, acc]) => ({ model, ...acc.summarize() }))
    .sort((a, b) => b.total - a.total);
}

function finalizeBucketModelTotals(byModel: Map<string, number>): Array<{ model: string; total: number }> {
  return [...byModel.entries()]
    .map(([model, total]) => ({ model, total }))
    .sort((a, b) => b.total - a.total);
}

interface OverviewPeriodCollector {
  id: 'today' | '7d' | '30d';
  days: number;
  from: string;
  to: string;
  unit: 'hour' | 'day';
  sinceMs: number;
  totals: CountsAccumulator;
  models: Map<string, CountsAccumulator>;
  buckets: Map<string, { totals: CountsAccumulator; models: Map<string, CountsAccumulator> }>;
}

function createOverviewPeriodCollector(id: 'today' | '7d' | '30d', tz: string, nowMs: number): OverviewPeriodCollector {
  const days = id === 'today' ? 1 : id === '7d' ? 7 : 30;
  const unit = id === 'today' ? 'hour' : 'day';
  const todayStr = formatInTz(nowMs, tz, 'date');
  const from = id === 'today' ? todayStr : formatInTz(nowMs - (days - 1) * 86_400_000, tz, 'date');
  const sinceMs = id === 'today' ? nowMs - 24 * 3600_000 : nowMs - days * 86_400_000;
  const buckets = new Map<string, { totals: CountsAccumulator; models: Map<string, CountsAccumulator> }>();
  if (unit === 'hour') {
    for (let h = 0; h < 24; h++) {
      buckets.set(`${todayStr}T${String(h).padStart(2, '0')}`, {
        totals: new CountsAccumulator(false),
        models: new Map(),
      });
    }
  } else {
    for (let d = days - 1; d >= 0; d--) {
      buckets.set(formatInTz(nowMs - d * 86_400_000, tz, 'date'), {
        totals: new CountsAccumulator(false),
        models: new Map(),
      });
    }
  }
  return {
    id,
    days,
    from,
    to: todayStr,
    unit,
    sinceMs,
    totals: new CountsAccumulator(),
    models: new Map(),
    buckets,
  };
}

export function buildUsageOverview(
  db: HostDatabase,
  userId: string,
  role: UserRole,
  tz: string,
  requestedPeriod = '7d',
  resolvePrice?: UsagePriceResolver,
  scope: 'self' | 'all' = 'self',
) {
  const nowMs = Date.now();
  const effectiveRole: UserRole = role === 'admin' && scope === 'all' ? 'admin' : 'member';
  const todayStr = formatInTz(nowMs, tz, 'date');
  const collectors = [
    createOverviewPeriodCollector('today', tz, nowMs),
    createOverviewPeriodCollector('7d', tz, nowMs),
    createOverviewPeriodCollector('30d', tz, nowMs),
  ];

  forEachUsageRow(db, userId, effectiveRole, nowMs - 31 * 86_400_000, null, resolvePrice, (r) => {
    for (const col of collectors) {
      if (r.createdAtMs < col.sinceMs) continue;
      const key =
        col.unit === 'hour' ? formatInTz(r.createdAtMs, tz, 'hour') : formatInTz(r.createdAtMs, tz, 'date');
      if (col.unit === 'hour' && key.slice(0, 10) !== todayStr) continue;
      col.totals.add(r);
      addModelCounts(col.models, r);
      let bucket = col.buckets.get(key);
      if (!bucket) {
        bucket = { totals: new CountsAccumulator(false), models: new Map() };
        col.buckets.set(key, bucket);
      }
      bucket.totals.add(r);
      addModelCounts(bucket.models, r);
    }
  });

  const periods = collectors.map((col) => {
    const totals = col.totals.summarize();
    const buckets = [...col.buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([start, b]) => ({
        start,
        ...b.totals.summarize(),
        models: finalizeModelsList(b.models),
      }));
    return {
      id: col.id,
      days: col.days,
      from: col.from,
      to: col.to,
      unit: col.unit,
      ...totals,
      models: finalizeModelsList(col.models),
      buckets,
    };
  });
  const active = periods.find((p) => p.id === requestedPeriod) ?? periods[1]!;

  return {
    date: todayStr,
    timeZone: tz,
    total: active.total,
    input: active.input,
    output: active.output,
    cached: active.cached,
    cacheRead: active.cached,
    cacheWrite: active.cacheWrite,
    reasoning: active.reasoning,
    requests: active.requests,
    period: active.id,
    periods,
  };
}

export function buildUsageReport(
  db: HostDatabase,
  userId: string,
  role: UserRole,
  params: {
    timeZone: string;
    range: string;
    from?: string;
    to?: string;
    scope?: string;
    filters: Record<string, string>;
    allowedScenarios?: readonly string[] | null;
    offset: number;
    limit: number;
    resolvePrice?: UsagePriceResolver;
  },
) {
  const nowMs = Date.now();
  const tz = params.timeZone || 'UTC';
  const todayStr = formatInTz(nowMs, tz, 'date');
  const rangeId = ['today', '7d', '30d', 'all', 'custom'].includes(params.range) ? params.range : '7d';
  let days = rangeId === 'today' ? 1 : rangeId === '7d' ? 7 : rangeId === '30d' ? 30 : 365;
  let sinceMs = rangeId === 'all' ? 0 : nowMs - days * 86_400_000;
  let untilMs = nowMs + 86_400_000;
  if (rangeId === 'custom' && params.from) {
    const parsedFrom = Date.parse(params.from);
    if (Number.isFinite(parsedFrom)) sinceMs = parsedFrom;
    if (params.to) {
      const parsedTo = Date.parse(params.to);
      if (Number.isFinite(parsedTo)) untilMs = parsedTo + 86_400_000;
    }
    days = Math.max(1, Math.ceil((untilMs - sinceMs) / 86_400_000));
  }
  const scope = params.scope === 'all' && role === 'admin' ? 'all' : 'self';
  const effectiveRole: UserRole = role === 'admin' && scope === 'all' ? 'admin' : 'member';

  const loadSince = rangeId === 'all' ? 0 : Math.max(0, sinceMs - days * 86_400_000);
  const ownedAgents = db.listOwnedAgentRecords(userId);
  const ownAgentIds = new Set(ownedAgents.map((a) => a.id));
  const agentNames = new Map<string, string>();
  for (const ag of ownedAgents) {
    agentNames.set(ag.id, ag.name);
  }
  const redactAgentId = (r: UsageRow): string =>
    !r.agentId ? '' : r.userId === userId || ownAgentIds.has(r.agentId) ? r.agentId : '__other_user_bot__';
  const formatAgentLabel = (k: string): string =>
    k === '__other_user_bot__' ? 'Other User Bot' : (agentNames.get(k) ?? k);
  const allowedScenarioSet =
    Array.isArray(params.allowedScenarios) && params.allowedScenarios.length > 0
      ? new Set(params.allowedScenarios.map((s) => s.trim()).filter(Boolean))
      : null;
  const matchesFilter = (r: UsageRow): boolean => {
    if (allowedScenarioSet) {
      if (!r.scenario || !allowedScenarioSet.has(r.scenario)) return false;
    }
    if (params.filters.model && r.model !== params.filters.model) return false;
    if (params.filters.provider && r.providerId !== params.filters.provider) return false;
    if (params.filters.profile && r.profileId !== params.filters.profile) return false;
    if (params.filters.kind && r.kind !== params.filters.kind) return false;
    if (params.filters.scenario && r.scenario !== params.filters.scenario) return false;
    if (params.filters.role && r.role !== params.filters.role) return false;
    if (params.filters.subagentId && r.subagentId !== params.filters.subagentId) return false;
    if (params.filters.agent) {
      const targetAgentKey =
        params.filters.agent === '__other_user_bot__' || ownAgentIds.has(params.filters.agent)
          ? params.filters.agent
          : '__blocked__';
      if (redactAgentId(r) !== targetAgentKey) return false;
    }
    if (params.filters.user && r.userId !== params.filters.user) return false;
    if (params.filters.status && r.status !== params.filters.status) return false;
    return true;
  };

  const userNames = new Map<string, string>();
  if (scope === 'all') {
    for (const u of db.listUsers()) {
      userNames.set(u.id, u.displayName || u.username);
    }
  } else {
    const selfUser = db.getUserById(userId);
    if (selfUser) {
      userNames.set(selfUser.id, selfUser.displayName || selfUser.username);
    }
  }

  const unit: 'hour' | 'day' | 'month' =
    rangeId === 'today' ? 'hour' : rangeId === 'all' || days > 120 ? 'month' : 'day';
  const periodId: 'today' | '7d' | '30d' =
    rangeId === 'today' ? 'today' : rangeId === '30d' ? '30d' : '7d';
  const periodDays = periodId === 'today' ? 1 : periodId === '7d' ? 7 : 30;
  const periodFrom =
    periodId === 'today' ? todayStr : formatInTz(nowMs - (periodDays - 1) * 86_400_000, tz, 'date');

  const bucketMap = new Map<string, { counts: CountsAccumulator; models: Map<string, number> }>();
  const ensureBucket = (key: string) => {
    let b = bucketMap.get(key);
    if (!b) {
      b = { counts: new CountsAccumulator(false), models: new Map() };
      bucketMap.set(key, b);
    }
    return b;
  };
  let bucketSince = 0;
  let requireTodayBucketMatch = false;
  if (unit !== 'month') {
    if (rangeId === 'custom' && params.from && params.to) {
      for (let ms = sinceMs; ms < untilMs; ms += 86_400_000) {
        ensureBucket(formatInTz(ms, tz, 'date'));
      }
    } else if (periodId === 'today') {
      for (let h = 0; h < 24; h++) {
        ensureBucket(`${todayStr}T${String(h).padStart(2, '0')}`);
      }
      bucketSince = nowMs - 24 * 3600_000;
      requireTodayBucketMatch = true;
    } else {
      bucketSince = nowMs - periodDays * 86_400_000;
      for (let d = periodDays - 1; d >= 0; d--) {
        ensureBucket(formatInTz(nowMs - d * 86_400_000, tz, 'date'));
      }
    }
  }

  const prevAcc = rangeId === 'all' ? null : new CountsAccumulator();
  const totalsAcc = new CountsAccumulator();
  const dimMaps = {
    model: new Map<string, CountsAccumulator>(),
    provider: new Map<string, CountsAccumulator>(),
    profile: new Map<string, CountsAccumulator>(),
    kind: new Map<string, CountsAccumulator>(),
    scenario: new Map<string, CountsAccumulator>(),
    role: new Map<string, CountsAccumulator>(),
    agent: new Map<string, CountsAccumulator>(),
    user: new Map<string, CountsAccumulator>(),
  };
  const optionMaps = {
    model: new Map<string, number>(),
    provider: new Map<string, number>(),
    profile: new Map<string, number>(),
    kind: new Map<string, number>(),
    scenario: new Map<string, number>(),
    role: new Map<string, number>(),
    agent: new Map<string, number>(),
    user: new Map<string, number>(),
    status: new Map<string, number>(),
  };
  const incDim = (map: Map<string, CountsAccumulator>, rawKey: string, r: UsageRow) => {
    const k = rawKey || '(none)';
    let acc = map.get(k);
    if (!acc) {
      acc = new CountsAccumulator(false);
      map.set(k, acc);
    }
    acc.add(r);
  };
  const incOpt = (map: Map<string, number>, rawKey: string) => {
    const k = rawKey || '(none)';
    map.set(k, (map.get(k) ?? 0) + 1);
  };

  const pageOffset = Math.max(0, params.offset);
  const pageLimit = Math.max(0, params.limit);
  const pageItems: Array<{
    id: string;
    at: string;
    kind: string;
    scenario: string | null;
    role: UsageExecutionRole;
    subagentId: string | null;
    model: string;
    agentId: string;
    agent: string;
    userId: string;
    user: string;
    profileId: string;
    profile: string;
    providerId: string;
    provider: string;
    input: number;
    output: number;
    total: number;
    cached: number;
    cacheWrite: number;
    reasoning: number;
    durationMs: number | null;
    ttftMs: number | null;
    generationMs: number | null;
    cacheHitRate: number | null;
    outputTokensPerSec: number | null;
    totalTokensPerSec: number | null;
    status: string;
    cost: number | null;
    createdAtMs: number;
  }> = [];
  let matchedCount = 0;

  forEachUsageRow(db, userId, effectiveRole, loadSince, untilMs, params.resolvePrice, (r) => {
    if (r.createdAtMs < sinceMs) {
      if (prevAcc && matchesFilter(r)) {
        prevAcc.add(r);
      }
      return;
    }
    if (rangeId === 'today' && formatInTz(r.createdAtMs, tz, 'date') !== todayStr) {
      return;
    }

    const safeAgentId = redactAgentId(r);
    incOpt(optionMaps.model, r.model);
    incOpt(optionMaps.provider, r.providerId);
    incOpt(optionMaps.profile, r.profileId);
    incOpt(optionMaps.kind, r.kind);
    incOpt(optionMaps.scenario, r.scenario ?? '');
    incOpt(optionMaps.role, r.role);
    incOpt(optionMaps.agent, safeAgentId);
    incOpt(optionMaps.user, r.userId);
    incOpt(optionMaps.status, r.status);

    if (!matchesFilter(r)) return;

    totalsAcc.add(r);

    if (unit === 'month') {
      const mKey = formatInTz(r.createdAtMs, tz, 'date').slice(0, 7);
      const b = ensureBucket(mKey);
      b.counts.add(r);
      b.models.set(r.model, (b.models.get(r.model) ?? 0) + r.input + r.output);
    } else if (rangeId === 'custom' && params.from && params.to) {
      const dKey = formatInTz(r.createdAtMs, tz, 'date');
      const b = ensureBucket(dKey);
      b.counts.add(r);
      b.models.set(r.model, (b.models.get(r.model) ?? 0) + r.input + r.output);
    } else if (r.createdAtMs >= bucketSince) {
      const key =
        periodId === 'today' ? formatInTz(r.createdAtMs, tz, 'hour') : formatInTz(r.createdAtMs, tz, 'date');
      if (!requireTodayBucketMatch || key.slice(0, 10) === todayStr) {
        const b = ensureBucket(key);
        b.counts.add(r);
        b.models.set(r.model, (b.models.get(r.model) ?? 0) + r.input + r.output);
      }
    }

    incDim(dimMaps.model, r.model, r);
    incDim(dimMaps.provider, r.providerId, r);
    incDim(dimMaps.profile, r.profileId, r);
    incDim(dimMaps.kind, r.kind, r);
    incDim(dimMaps.scenario, r.scenario ?? '', r);
    incDim(dimMaps.role, r.role, r);
    incDim(dimMaps.agent, safeAgentId, r);
    incDim(dimMaps.user, r.userId, r);

    if (matchedCount >= pageOffset && pageItems.length < pageLimit) {
      const total = r.input + r.output;
      const genMs = effectiveGenerationMs(r);
      const visibleOutput = effectiveOutputTokens(r);
      const cacheHitRate = r.input > 0 ? Math.min(1, Math.max(0, r.cached / r.input)) : null;
      const { outputTokensPerSec, totalTokensPerSec } = computeTokenSpeeds(
        visibleOutput,
        total,
        genMs,
      );
      pageItems.push({
        id: r.id,
        at: new Date(r.createdAtMs).toISOString(),
        kind: r.kind,
        scenario: r.scenario,
        role: r.role,
        subagentId: r.subagentId,
        model: r.model,
        agentId: safeAgentId,
        agent: safeAgentId ? formatAgentLabel(safeAgentId) : '',
        userId: r.userId,
        user: userNames.get(r.userId) ?? r.userId,
        profileId: r.profileId,
        profile: r.profileId,
        providerId: r.providerId,
        provider: r.providerId,
        input: r.input,
        output: r.output,
        total,
        cached: r.cached,
        cacheWrite: r.cacheWrite,
        reasoning: r.reasoning,
        durationMs: r.latencyMs,
        ttftMs: r.ttftMs,
        generationMs: r.generationMs,
        cacheHitRate,
        outputTokensPerSec,
        totalTokensPerSec,
        status: r.status,
        cost: r.costUsd,
        // Legacy flat fields preserved for older tests/clients
        createdAtMs: r.createdAtMs,
      });
    }
    matchedCount++;
  });

  const previousTotals = prevAcc ? prevAcc.summarize() : null;
  const totals = totalsAcc.summarize();
  const pctDelta = (cur: number | null, prev: number | null): number | null =>
    cur !== null && prev !== null && prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 1000 : null;
  const changes = previousTotals
    ? {
        requests: pctDelta(totals.requests, previousTotals.requests),
        total: pctDelta(totals.total, previousTotals.total),
        input: pctDelta(totals.input, previousTotals.input),
        output: pctDelta(totals.output, previousTotals.output),
        cached: pctDelta(totals.cached, previousTotals.cached),
        cacheWrite: pctDelta(totals.cacheWrite, previousTotals.cacheWrite),
        reasoning: pctDelta(totals.reasoning, previousTotals.reasoning),
        cacheHitRate: pctDelta(totals.cacheHitRate, previousTotals.cacheHitRate),
        avgDurationMs: pctDelta(totals.avgDurationMs, previousTotals.avgDurationMs),
        p50DurationMs: pctDelta(totals.p50DurationMs, previousTotals.p50DurationMs),
        p95DurationMs: pctDelta(totals.p95DurationMs, previousTotals.p95DurationMs),
        avgTtftMs: pctDelta(totals.avgTtftMs, previousTotals.avgTtftMs),
        p50TtftMs: pctDelta(totals.p50TtftMs, previousTotals.p50TtftMs),
        p90TtftMs: pctDelta(totals.p90TtftMs, previousTotals.p90TtftMs),
        p95TtftMs: pctDelta(totals.p95TtftMs, previousTotals.p95TtftMs),
        p99TtftMs: pctDelta(totals.p99TtftMs, previousTotals.p99TtftMs),
        ttftCoverage: pctDelta(totals.ttftCoverage, previousTotals.ttftCoverage),
        uncachedInputTokens: pctDelta(totals.uncachedInputTokens, previousTotals.uncachedInputTokens),
        outputTokensPerSec: pctDelta(totals.outputTokensPerSec, previousTotals.outputTokensPerSec),
        failureRate: pctDelta(totals.failureRate, previousTotals.failureRate),
        cost: pctDelta(totals.cost, previousTotals.cost),
        // Legacy aliases
        totalTokens: pctDelta(totals.total, previousTotals.total),
        inputTokens: pctDelta(totals.input, previousTotals.input),
        outputTokens: pctDelta(totals.output, previousTotals.output),
      }
    : null;

  const reportBuckets = [...bucketMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([start, b]) => ({
      start,
      ...b.counts.summarize(),
      models: finalizeBucketModelTotals(b.models),
    }));

  const finalizeDim = (map: Map<string, CountsAccumulator>, labelFn?: (k: string) => string) =>
    [...map.entries()]
      .map(([key, acc]) => {
        const c = acc.summarize();
        return {
          key,
          label: key === '(none)' ? null : labelFn ? labelFn(key) : key,
          share: totals.total > 0 ? c.total / totals.total : 0,
          ...c,
        };
      })
      .sort((a, b) => b.total - a.total);

  const finalizeOptions = (map: Map<string, number>, labelFn?: (k: string) => string) =>
    [...map.entries()].map(([key, requests]) => ({
      key,
      label: key === '(none)' ? null : labelFn ? labelFn(key) : key,
      requests,
    }));

  const modelDim = finalizeDim(dimMaps.model);
  const series = modelDim.slice(0, 7).map((m) => m.key);

  const roleOrder: UsageExecutionRole[] = ['main', 'worker', 'decision', 'compaction', 'other'];
  const roleBreakdown = roleOrder
    .filter((roleKey) => roleKey !== 'other' || dimMaps.role.has('other'))
    .map((roleKey) => {
      const c = (dimMaps.role.get(roleKey) ?? new CountsAccumulator(false)).summarize();
      return {
        role: roleKey,
        labelZh: USAGE_ROLE_META[roleKey].zh,
        labelEn: USAGE_ROLE_META[roleKey].en,
        share: totals.total > 0 ? c.total / totals.total : 0,
        ...c,
      };
    });

  return {
    ok: true,
    version: 2,
    timeZone: tz,
    today: todayStr,
    generatedAt: new Date(nowMs).toISOString(),
    range: {
      id: rangeId,
      from: params.from || periodFrom,
      to: params.to || todayStr,
      days,
      unit,
    },
    previous: previousTotals
      ? {
          from: formatInTz(loadSince, tz, 'date'),
          to: formatInTz(Math.max(loadSince, sinceMs - 1), tz, 'date'),
        }
      : null,
    filters: params.filters,
    priced: totals.costRecorded > 0,
    currency: totals.costRecorded > 0 ? 'USD' : null,
    scope,
    canViewAllUsers: role === 'admin',
    multiUser: userNames.size > 1,
    currentUserId: userId,
    totals,
    previousTotals,
    changes,
    series,
    buckets: reportBuckets,
    dimensions: {
      model: modelDim,
      provider: finalizeDim(dimMaps.provider),
      profile: finalizeDim(dimMaps.profile),
      kind: finalizeDim(dimMaps.kind),
      scenario: finalizeDim(dimMaps.scenario),
      role: finalizeDim(dimMaps.role, (k) => USAGE_ROLE_META[k as UsageExecutionRole]?.zh ?? k),
      agent: finalizeDim(dimMaps.agent, formatAgentLabel),
      user: finalizeDim(dimMaps.user, (k) => userNames.get(k) ?? k),
    },
    roleBreakdown,
    options: {
      model: finalizeOptions(optionMaps.model),
      provider: finalizeOptions(optionMaps.provider),
      profile: finalizeOptions(optionMaps.profile),
      kind: finalizeOptions(optionMaps.kind),
      scenario: finalizeOptions(optionMaps.scenario),
      role: finalizeOptions(optionMaps.role, (k) => USAGE_ROLE_META[k as UsageExecutionRole]?.zh ?? k),
      agent: finalizeOptions(optionMaps.agent, formatAgentLabel),
      user: finalizeOptions(optionMaps.user, (k) => userNames.get(k) ?? k),
      status: finalizeOptions(optionMaps.status),
    },
    recorded: {
      rows: matchedCount,
      agent: matchedCount,
      duration: totals.durationRecorded,
      status: totals.statusRecorded,
      profile: matchedCount,
    },
    requests: {
      total: matchedCount,
      offset: params.offset,
      limit: params.limit,
      items: pageItems,
    },
    // Legacy flat fields preserved for older callers
    total: matchedCount,
    items: pageItems,
  };
}
