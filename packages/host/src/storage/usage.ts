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

function loadRows(
  db: HostDatabase,
  userId: string,
  role: UserRole,
  sinceMs = 0,
  resolvePrice?: UsagePriceResolver,
): UsageRow[] {
  const eventRows =
    role === 'admin'
      ? (db.db
          .prepare('SELECT * FROM token_usage_events WHERE created_at_ms >= ? ORDER BY created_at_ms DESC')
          .all(sinceMs) as Record<string, unknown>[])
      : (db.db
          .prepare('SELECT * FROM token_usage_events WHERE user_id = ? AND created_at_ms >= ? ORDER BY created_at_ms DESC')
          .all(userId, sinceMs) as Record<string, unknown>[]);

  const ledgerRows =
    role === 'admin'
      ? (db.db
          .prepare('SELECT * FROM usage_ledger WHERE created_at_ms >= ? ORDER BY created_at_ms DESC')
          .all(sinceMs) as Record<string, unknown>[])
      : (db.db
          .prepare('SELECT * FROM usage_ledger WHERE user_id = ? AND created_at_ms >= ? ORDER BY created_at_ms DESC')
          .all(userId, sinceMs) as Record<string, unknown>[]);

  const byId = new Map<string, UsageRow>();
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
  const mapRow = (r: Record<string, unknown>, resolvePricing: boolean): UsageRow => {
    const input = Number(r.input_tokens ?? 0);
    const output = Number(r.output_tokens ?? 0);
    const cached = Number(r.cached_tokens ?? r.cache_read_tokens ?? 0);
    const cacheWrite = Number(r.cache_write_tokens ?? 0);
    const model = String(r.model || 'unknown');
    const providerId = String(r.provider_id);
    const profileId = String(r.profile_id);
    const storedCost = r.cost_usd !== null && r.cost_usd !== undefined ? Number(r.cost_usd) : null;
    const costUsd =
      storedCost !== null && Number.isFinite(storedCost)
        ? storedCost
        : resolvePricing
          ? computeUsageCostUsd(
              { inputTokens: input, outputTokens: output, cachedTokens: cached, cacheWriteTokens: cacheWrite },
              cachedPriceLookup(model, providerId, profileId),
            )
          : null;
    const kind = String(r.kind || 'chat');
    return {
      id: String(r.id),
      userId: String(r.user_id),
      agentId: String(r.agent_id),
      subagentId: r.subagent_id ? String(r.subagent_id) : null,
      providerId,
      profileId,
      model,
      kind,
      role: resolveUsageRole(kind),
      status: String(r.status || 'ok'),
      input,
      output,
      cached,
      cacheWrite,
      reasoning: Number(r.reasoning_tokens ?? 0),
      latencyMs: r.latency_ms !== null && r.latency_ms !== undefined ? Number(r.latency_ms) : null,
      ttftMs: r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      generationMs: r.generation_ms !== null && r.generation_ms !== undefined ? Number(r.generation_ms) : null,
      costUsd,
      createdAtMs: Number(r.created_at_ms),
    };
  };

  for (const r of eventRows) {
    const mapped = mapRow(r, true);
    byId.set(mapped.id, mapped);
  }

  let hasLedgerOnly = false;
  for (const r of ledgerRows) {
    const id = String(r.id);
    const existing = byId.get(id);
    if (existing) {
      if (existing.ttftMs === null && r.ttft_ms !== null && r.ttft_ms !== undefined) {
        existing.ttftMs = Number(r.ttft_ms);
      }
      if (existing.generationMs === null && r.generation_ms !== null && r.generation_ms !== undefined) {
        existing.generationMs = Number(r.generation_ms);
      }
      if (existing.costUsd === null) {
        const ledgerInput = Number(r.input_tokens ?? 0);
        const ledgerOutput = Number(r.output_tokens ?? 0);
        const ledgerCached = Number(r.cached_tokens ?? r.cache_read_tokens ?? 0);
        const ledgerCacheWrite = Number(r.cache_write_tokens ?? 0);
        const ledgerCost = computeUsageCostUsd(
          {
            inputTokens: ledgerInput,
            outputTokens: ledgerOutput,
            cachedTokens: ledgerCached,
            cacheWriteTokens: ledgerCacheWrite,
          },
          cachedPriceLookup(
            String(r.model || 'unknown'),
            String(r.provider_id),
            String(r.profile_id),
          ),
        );
        if (ledgerCost !== null) existing.costUsd = ledgerCost;
      }
      continue;
    }
    const mapped = mapRow(r, true);
    byId.set(mapped.id, mapped);
    hasLedgerOnly = true;
  }

  const rows = [...byId.values()];
  return hasLedgerOnly ? rows.sort((a, b) => b.createdAtMs - a.createdAtMs) : rows;
}

function effectiveGenerationMs(r: Pick<UsageRow, 'generationMs' | 'latencyMs'>): number | null {
  if (r.generationMs !== null && r.generationMs > 0) {
    // Guard against non-streaming / single-tick clamped 1ms generation time distorting tok/s
    if (r.generationMs <= 1 && r.latencyMs !== null && r.latencyMs > 50) {
      return r.latencyMs;
    }
    return r.generationMs;
  }
  if (r.latencyMs !== null && r.latencyMs > 0) {
    return r.latencyMs;
  }
  return null;
}

function summarizeCounts(rows: UsageRow[]) {
  let input = 0;
  let output = 0;
  let cached = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  let failed = 0;
  let cancelled = 0;
  let durationRecorded = 0;
  let ttftRecorded = 0;
  let cost = 0;
  let costRecorded = 0;
  const durations: number[] = [];
  const ttfts: number[] = [];
  let genMsTotal = 0;

  for (const r of rows) {
    input += r.input;
    output += r.output;
    cached += r.cached;
    cacheWrite += r.cacheWrite;
    reasoning += r.reasoning;
    if (r.status === 'error') failed++;
    if (r.status === 'cancelled') cancelled++;
    if (r.latencyMs !== null && r.latencyMs >= 0) {
      durationRecorded++;
      durations.push(r.latencyMs);
    }
    if (r.ttftMs !== null && r.ttftMs >= 0) {
      ttftRecorded++;
      ttfts.push(r.ttftMs);
    }
    const effGenMs = effectiveGenerationMs(r);
    if (effGenMs !== null) {
      genMsTotal += effGenMs;
    }
    if (r.costUsd !== null) {
      costRecorded++;
      cost += r.costUsd;
    }
  }

  durations.sort((a, b) => a - b);
  ttfts.sort((a, b) => a - b);
  const avgDurationMs =
    durations.length > 0 ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : null;
  const p50DurationMs = durations.length > 0 ? durations[Math.floor(durations.length * 0.5)]! : null;
  const p95DurationMs = durations.length > 0 ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]! : null;
  const avgTtftMs = ttfts.length > 0 ? Math.round(ttfts.reduce((s, d) => s + d, 0) / ttfts.length) : null;
  const p50TtftMs = ttfts.length > 0 ? ttfts[Math.floor(ttfts.length * 0.5)]! : null;
  const total = input + output;
  const requests = rows.length;
  const genSec = genMsTotal > 0 ? genMsTotal / 1000 : 0;
  const outputTokensPerSec = genSec > 0 && output > 0 ? Math.round((output / genSec) * 10) / 10 : null;
  const totalTokensPerSec = genSec > 0 && total > 0 ? Math.round((total / genSec) * 10) / 10 : null;

  return {
    requests,
    input,
    output,
    total,
    cached,
    cacheWrite,
    reasoning,
    totalTokens: total,
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cached,
    failed,
    cancelled,
    statusRecorded: requests,
    durationRecorded,
    ttftRecorded,
    costRecorded,
    avgDurationMs,
    p50DurationMs,
    p95DurationMs,
    avgTtftMs,
    p50TtftMs,
    outputTokensPerSec,
    totalTokensPerSec,
    failureRate: requests > 0 ? failed / requests : null,
    cacheHitRate: input > 0 ? Math.min(1, Math.max(0, cached / input)) : null,
    cost: costRecorded > 0 ? cost : null,
  };
}

function buildModelsList(rows: UsageRow[]) {
  const byModel = new Map<string, UsageRow[]>();
  for (const r of rows) {
    const arr = byModel.get(r.model) ?? [];
    arr.push(r);
    byModel.set(r.model, arr);
  }
  return [...byModel.entries()]
    .map(([model, list]) => {
      const c = summarizeCounts(list);
      return { model, ...c };
    })
    .sort((a, b) => b.total - a.total);
}

function buildBucketModelTotals(rows: UsageRow[]): Array<{ model: string; total: number }> {
  const byModel = new Map<string, number>();
  for (const r of rows) {
    byModel.set(r.model, (byModel.get(r.model) ?? 0) + r.input + r.output);
  }
  return [...byModel.entries()]
    .map(([model, total]) => ({ model, total }))
    .sort((a, b) => b.total - a.total);
}

function buildPeriodBlock(id: 'today' | '7d' | '30d', allRows: UsageRow[], tz: string, nowMs: number) {
  const days = id === 'today' ? 1 : id === '7d' ? 7 : 30;
  const unit = id === 'today' ? 'hour' : 'day';
  const todayStr = formatInTz(nowMs, tz, 'date');
  const fromStr = id === 'today' ? todayStr : formatInTz(nowMs - (days - 1) * 86_400_000, tz, 'date');
  const sinceMs = id === 'today' ? nowMs - 24 * 3600_000 : nowMs - days * 86_400_000;

  const bucketMap = new Map<string, UsageRow[]>();
  let rows: UsageRow[];
  if (unit === 'hour') {
    for (let h = 0; h < 24; h++) {
      bucketMap.set(`${todayStr}T${String(h).padStart(2, '0')}`, []);
    }
    rows = [];
    for (const r of allRows) {
      if (r.createdAtMs < sinceMs) continue;
      const key = formatInTz(r.createdAtMs, tz, 'hour');
      if (key.slice(0, 10) !== todayStr) continue;
      rows.push(r);
      const arr = bucketMap.get(key) ?? [];
      arr.push(r);
      bucketMap.set(key, arr);
    }
  } else {
    rows = allRows.filter((r) => r.createdAtMs >= sinceMs);
    for (let d = days - 1; d >= 0; d--) {
      bucketMap.set(formatInTz(nowMs - d * 86_400_000, tz, 'date'), []);
    }
    for (const r of rows) {
      const key = formatInTz(r.createdAtMs, tz, 'date');
      const arr = bucketMap.get(key) ?? [];
      arr.push(r);
      bucketMap.set(key, arr);
    }
  }

  const buckets = [...bucketMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([start, list]) => ({
      start,
      ...summarizeCounts(list),
      models: buildModelsList(list),
    }));

  const totals = summarizeCounts(rows);
  return {
    id,
    days,
    from: fromStr,
    to: todayStr,
    unit,
    ...totals,
    models: buildModelsList(rows),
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
  const rows = loadRows(db, userId, effectiveRole, nowMs - 31 * 86_400_000, resolvePrice);
  const periods = [
    buildPeriodBlock('today', rows, tz, nowMs),
    buildPeriodBlock('7d', rows, tz, nowMs),
    buildPeriodBlock('30d', rows, tz, nowMs),
  ];
  const active = periods.find((p) => p.id === requestedPeriod) ?? periods[1]!;

  return {
    date: formatInTz(nowMs, tz, 'date'),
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
  const allLoadedRows = loadRows(db, userId, effectiveRole, loadSince, params.resolvePrice);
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
  const matchesFilter = (r: UsageRow): boolean => {
    if (params.filters.model && r.model !== params.filters.model) return false;
    if (params.filters.provider && r.providerId !== params.filters.provider) return false;
    if (params.filters.profile && r.profileId !== params.filters.profile) return false;
    if (params.filters.kind && r.kind !== params.filters.kind) return false;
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
  const baseRows = allLoadedRows.filter((r) => {
    if (r.createdAtMs < sinceMs || r.createdAtMs > untilMs) return false;
    if (rangeId === 'today' && formatInTz(r.createdAtMs, tz, 'date') !== todayStr) return false;
    return true;
  });
  const filtered = baseRows.filter(matchesFilter);
  const prevRows =
    rangeId === 'all'
      ? []
      : allLoadedRows.filter((r) => r.createdAtMs >= loadSince && r.createdAtMs < sinceMs && matchesFilter(r));
  const previousTotals = rangeId === 'all' ? null : summarizeCounts(prevRows);

  const totals = summarizeCounts(filtered);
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
        outputTokensPerSec: pctDelta(totals.outputTokensPerSec, previousTotals.outputTokensPerSec),
        failureRate: pctDelta(totals.failureRate, previousTotals.failureRate),
        cost: pctDelta(totals.cost, previousTotals.cost),
        // Legacy aliases
        totalTokens: pctDelta(totals.total, previousTotals.total),
        inputTokens: pctDelta(totals.input, previousTotals.input),
        outputTokens: pctDelta(totals.output, previousTotals.output),
      }
    : null;
  const unit: 'hour' | 'day' | 'month' =
    rangeId === 'today' ? 'hour' : rangeId === 'all' || days > 120 ? 'month' : 'day';
  const periodId: 'today' | '7d' | '30d' =
    rangeId === 'today' ? 'today' : rangeId === '30d' ? '30d' : '7d';
  const periodDays = periodId === 'today' ? 1 : periodId === '7d' ? 7 : 30;
  const periodFrom =
    periodId === 'today' ? todayStr : formatInTz(nowMs - (periodDays - 1) * 86_400_000, tz, 'date');
  const buildReportBucketEntries = (map: Map<string, UsageRow[]>) =>
    [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([start, list]) => ({
        start,
        ...summarizeCounts(list),
        models: buildBucketModelTotals(list),
      }));

  let reportBuckets: ReturnType<typeof buildReportBucketEntries>;
  if (unit === 'month') {
    const mMap = new Map<string, UsageRow[]>();
    for (const r of filtered) {
      const mKey = formatInTz(r.createdAtMs, tz, 'date').slice(0, 7);
      const arr = mMap.get(mKey) ?? [];
      arr.push(r);
      mMap.set(mKey, arr);
    }
    reportBuckets = buildReportBucketEntries(mMap);
  } else if (rangeId === 'custom' && params.from && params.to) {
    const dMap = new Map<string, UsageRow[]>();
    for (let ms = sinceMs; ms < untilMs; ms += 86_400_000) {
      dMap.set(formatInTz(ms, tz, 'date'), []);
    }
    for (const r of filtered) {
      const dKey = formatInTz(r.createdAtMs, tz, 'date');
      const arr = dMap.get(dKey) ?? [];
      arr.push(r);
      dMap.set(dKey, arr);
    }
    reportBuckets = buildReportBucketEntries(dMap);
  } else {
    const bucketMap = new Map<string, UsageRow[]>();
    if (periodId === 'today') {
      for (let h = 0; h < 24; h++) {
        bucketMap.set(`${todayStr}T${String(h).padStart(2, '0')}`, []);
      }
      const since = nowMs - 24 * 3600_000;
      for (const r of filtered) {
        if (r.createdAtMs < since) continue;
        const key = formatInTz(r.createdAtMs, tz, 'hour');
        if (key.slice(0, 10) !== todayStr) continue;
        const arr = bucketMap.get(key) ?? [];
        arr.push(r);
        bucketMap.set(key, arr);
      }
    } else {
      const since = nowMs - periodDays * 86_400_000;
      for (let d = periodDays - 1; d >= 0; d--) {
        bucketMap.set(formatInTz(nowMs - d * 86_400_000, tz, 'date'), []);
      }
      for (const r of filtered) {
        if (r.createdAtMs < since) continue;
        const key = formatInTz(r.createdAtMs, tz, 'date');
        const arr = bucketMap.get(key) ?? [];
        arr.push(r);
        bucketMap.set(key, arr);
      }
    }
    reportBuckets = buildReportBucketEntries(bucketMap);
  }

  const userNames = new Map<string, string>();
  for (const u of db.listUsers()) {
    userNames.set(u.id, u.displayName || u.username);
  }

  const buildDim = (keyFn: (r: UsageRow) => string, labelFn?: (k: string) => string) => {
    const map = new Map<string, UsageRow[]>();
    for (const r of filtered) {
      const k = keyFn(r) || '(none)';
      const arr = map.get(k) ?? [];
      arr.push(r);
      map.set(k, arr);
    }
    return [...map.entries()]
      .map(([key, list]) => {
        const c = summarizeCounts(list);
        return {
          key,
          label: key === '(none)' ? null : labelFn ? labelFn(key) : key,
          share: totals.total > 0 ? c.total / totals.total : 0,
          ...c,
        };
      })
      .sort((a, b) => b.total - a.total);
  };

  const buildOptions = (keyFn: (r: UsageRow) => string, labelFn?: (k: string) => string) => {
    const map = new Map<string, number>();
    for (const r of baseRows) {
      const k = keyFn(r) || '(none)';
      map.set(k, (map.get(k) ?? 0) + 1);
    }
    return [...map.entries()].map(([key, requests]) => ({
      key,
      label: key === '(none)' ? null : labelFn ? labelFn(key) : key,
      requests,
    }));
  };

  const modelDim = buildDim((r) => r.model);
  const series = modelDim.slice(0, 7).map((m) => m.key);

  const roleOrder: UsageExecutionRole[] = ['main', 'worker', 'decision', 'compaction', 'other'];
  const roleGroups = new Map<UsageExecutionRole, UsageRow[]>();
  for (const r of filtered) {
    const arr = roleGroups.get(r.role) ?? [];
    arr.push(r);
    roleGroups.set(r.role, arr);
  }
  const roleBreakdown = roleOrder
    .filter((roleKey) => roleKey !== 'other' || (roleGroups.get('other')?.length ?? 0) > 0)
    .map((roleKey) => {
      const list = roleGroups.get(roleKey) ?? [];
      const c = summarizeCounts(list);
      return {
        role: roleKey,
        labelZh: USAGE_ROLE_META[roleKey].zh,
        labelEn: USAGE_ROLE_META[roleKey].en,
        share: totals.total > 0 ? c.total / totals.total : 0,
        ...c,
      };
    });

  const pageItems = filtered.slice(params.offset, params.offset + params.limit).map((r) => {
    const safeAgentId = redactAgentId(r);
    const total = r.input + r.output;
    const genMs = effectiveGenerationMs(r);
    const genSec = genMs !== null && genMs > 0 ? genMs / 1000 : 0;
    const cacheHitRate = r.input > 0 ? Math.min(1, Math.max(0, r.cached / r.input)) : null;
    const outputTokensPerSec = genSec > 0 && r.output > 0 ? Math.round((r.output / genSec) * 10) / 10 : null;
    const totalTokensPerSec = genSec > 0 && total > 0 ? Math.round((total / genSec) * 10) / 10 : null;
    return {
      id: r.id,
      at: new Date(r.createdAtMs).toISOString(),
      kind: r.kind,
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
      provider: buildDim((r) => r.providerId),
      profile: buildDim((r) => r.profileId),
      kind: buildDim((r) => r.kind),
      role: buildDim((r) => r.role, (k) => USAGE_ROLE_META[k as UsageExecutionRole]?.zh ?? k),
      agent: buildDim(redactAgentId, formatAgentLabel),
      user: buildDim((r) => r.userId, (k) => userNames.get(k) ?? k),
    },
    roleBreakdown,
    options: {
      model: buildOptions((r) => r.model),
      provider: buildOptions((r) => r.providerId),
      profile: buildOptions((r) => r.profileId),
      kind: buildOptions((r) => r.kind),
      role: buildOptions((r) => r.role, (k) => USAGE_ROLE_META[k as UsageExecutionRole]?.zh ?? k),
      agent: buildOptions(redactAgentId, formatAgentLabel),
      user: buildOptions((r) => r.userId, (k) => userNames.get(k) ?? k),
      status: buildOptions((r) => r.status),
    },
    recorded: {
      rows: filtered.length,
      agent: filtered.length,
      duration: totals.durationRecorded,
      status: totals.statusRecorded,
      profile: filtered.length,
    },
    requests: {
      total: filtered.length,
      offset: params.offset,
      limit: params.limit,
      items: pageItems,
    },
    // Legacy flat fields preserved for older callers
    total: filtered.length,
    items: pageItems,
  };
}
