import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { HostDatabase } from '../storage/db.js';
import type { EventBus } from '../events/bus.js';
import { badRequest } from '../util/http.js';
import { fetchWithTransientRetry } from '../util/fetch-retry.js';
import { uuid } from '../util/ids.js';

const MAX_WEBHOOK_PAYLOAD_BYTES = 16 * 1024;

function parseCronField(field: string, min: number, max: number, normalizeSevenToZero = false): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const [rangePart, stepPart] = trimmed.split('/');
    if (stepPart !== undefined && stepPart.trim() === '') return null;
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart!.includes('-')) {
        const bounds = rangePart!.split('-');
        if (bounds.length !== 2 || bounds[0]!.trim() === '' || bounds[1]!.trim() === '') return null;
        const [a, b] = bounds.map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a! < min || b! > max || a! > b!) return null;
        start = a!;
        end = b!;
      } else {
        if (rangePart!.trim() === '') return null;
        const n = Number(rangePart);
        if (!Number.isInteger(n) || n < min || n > max) return null;
        start = n;
        end = stepPart !== undefined ? max : n;
      }
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

export function isValidCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return Boolean(
    parseCronField(fields[0]!, 0, 59) &&
      parseCronField(fields[1]!, 0, 23) &&
      parseCronField(fields[2]!, 1, 31) &&
      parseCronField(fields[3]!, 1, 12) &&
      parseCronField(fields[4]!, 0, 7, true),
  );
}

const DOW_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

type CronDateParts = { minute: number; hour: number; day: number; month: number; year: number; dow: number };

const cronFormatterCache = new Map<string, Intl.DateTimeFormat>();

function buildCronFormatter(timeZone?: string | null): Intl.DateTimeFormat {
  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : '';
  const wantUtc = !tz || tz.toUpperCase() === 'UTC';
  const cacheKey = wantUtc ? '__UTC__' : tz;
  const cached = cronFormatterCache.get(cacheKey);
  if (cached) return cached;
  const base: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  };
  let formatter: Intl.DateTimeFormat;
  if (!wantUtc) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', { ...base, timeZone: tz });
    } catch {
      // fallback to UTC below when an invalid IANA zone is provided
      formatter = new Intl.DateTimeFormat('en-US', { ...base, timeZone: 'UTC' });
    }
  } else {
    formatter = new Intl.DateTimeFormat('en-US', { ...base, timeZone: 'UTC' });
  }
  if (cronFormatterCache.size >= 128) cronFormatterCache.clear();
  cronFormatterCache.set(cacheKey, formatter);
  return formatter;
}

function getDatePartsWithFormatter(tsMs: number, fmt: Intl.DateTimeFormat): CronDateParts {
  const parts = fmt.formatToParts(new Date(tsMs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const rawHour = Number(map.hour ?? 0);
  return {
    minute: Number(map.minute ?? 0),
    hour: rawHour === 24 ? 0 : rawHour,
    day: Number(map.day ?? 1),
    month: Number(map.month ?? 1),
    year: Number(map.year ?? 1970),
    dow: DOW_MAP[map.weekday ?? ''] ?? 0,
  };
}

function getDatePartsInTimeZone(tsMs: number, timeZone?: string | null): CronDateParts {
  return getDatePartsWithFormatter(tsMs, buildCronFormatter(timeZone));
}

/**
 * Returns the epoch ms of the start of the next local calendar day.
 * DST transitions can shift the naive estimate by up to a couple of hours; the
 * estimate is therefore validated and corrected before returning, and on a day
 * whose midnight does not exist the first existing local time is returned.
 */
function nextLocalBoundary(
  tsMs: number,
  p: CronDateParts,
  targetLocal: number,
  fmt: Intl.DateTimeFormat,
): number {
  const tMinute = Math.floor(tsMs / 60_000) * 60_000;
  const currentOffset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - tMinute;
  let est = targetLocal - currentOffset;

  for (let i = 0; i < 3; i += 1) {
    const pe = getDatePartsWithFormatter(est, fmt);
    const estMinute = Math.floor(est / 60_000) * 60_000;
    const localAsUtc = Date.UTC(pe.year, pe.month - 1, pe.day, pe.hour, pe.minute);
    if (localAsUtc === targetLocal) return est;
    if (localAsUtc > targetLocal) {
      // Landed after the boundary (e.g. spring-forward across midnight).
      const back = localAsUtc - targetLocal;
      const candidate = est - back;
      if (candidate > tsMs) {
        const pc = getDatePartsWithFormatter(candidate, fmt);
        const candidateLocal = Date.UTC(pc.year, pc.month - 1, pc.day, pc.hour, pc.minute);
        if (candidateLocal === targetLocal) return candidate;
      }
      return est;
    }
    const newOffset = localAsUtc - estMinute;
    const nextEst = targetLocal - newOffset;
    if (nextEst === est) return est;
    est = nextEst;
  }
  return est;
}

function nextLocalDayStart(tsMs: number, p: CronDateParts, fmt: Intl.DateTimeFormat): number {
  return nextLocalBoundary(tsMs, p, Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0), fmt);
}

function nextLocalMonthStart(tsMs: number, p: CronDateParts, fmt: Intl.DateTimeFormat): number {
  return nextLocalBoundary(tsMs, p, Date.UTC(p.year, p.month, 1, 0, 0, 0), fmt);
}

export function computeNextCronRunMs(expr: string, fromMs = Date.now(), timeZone?: string | null): number | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const mins = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const dom = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const dow = parseCronField(fields[4]!, 0, 7, true);
  if (!mins || !hours || !dom || !months || !dow) return null;

  const sortedMinutes = Array.from(mins).sort((a, b) => a - b);
  const fmt = buildCronFormatter(timeZone);

  // Jump-based scan up to 366 days ahead in the configured timeZone
  let t = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const limit = t + 366 * 24 * 60 * 60_000;
  while (t <= limit) {
    const p = getDatePartsWithFormatter(t, fmt);
    if (!months.has(p.month)) {
      const nextMonth = nextLocalMonthStart(t, p, fmt);
      t = nextMonth > t ? nextMonth : t + 60_000;
      continue;
    }
    const dayMatches = dom.has(p.day) && dow.has(p.dow);
    if (!dayMatches) {
      const nextDay = nextLocalDayStart(t, p, fmt);
      t = nextDay > t ? nextDay : t + 60_000;
      continue;
    }
    if (!hours.has(p.hour)) {
      const delta = 60 - p.minute;
      t += Math.max(1, delta) * 60_000;
      continue;
    }
    if (mins.has(p.minute)) {
      return t;
    }
    const nextMinute = sortedMinutes.find((m) => m > p.minute);
    const delta = nextMinute !== undefined ? nextMinute - p.minute : 60 - p.minute;
    t += Math.max(1, delta) * 60_000;
  }
  return null;
}

export function signWebhookHmac(secret: string, body: string | Buffer): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verifyWebhookHmac(secret: string, body: string | Buffer, headerValue: string | undefined): boolean {
  if (!headerValue) return false;
  const cleaned = headerValue.startsWith('sha256=') ? headerValue.slice(7).trim() : headerValue.trim();
  const expected = signWebhookHmac(secret, body);
  const a = Buffer.from(cleaned, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyWebhookBearer(secret: string, authHeader: string | undefined): boolean {
  if (!authHeader || !secret) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const token = match[1]!.trim();
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export type AutomationTriggerType = 'cron' | 'webhook' | 'event' | 'manual';

export interface AutomationTriggerPayloadContext {
  rawBody?: string;
  parsed?: unknown;
  contentType?: string;
  sourceIp?: string | null;
}

export type AutomationSummaryRecord = {
  id: string;
  agentId: string;
  name: string;
  triggerType: AutomationTriggerType;
  schedule: { kind: AutomationTriggerType; cron?: string; timeZone?: string };
  cron: string;
  timeZone?: string;
  scheduleMeta?: Record<string, unknown>;
  triggerPresentation?: string;
  triggerDescription?: string;
  eventTrigger?: Record<string, unknown>;
  deliveryTarget?: string;
  enabled: boolean;
  prompt: string;
  lastRunAt?: number;
  lastRunAtMs: number | null;
  nextRunAt?: number;
  nextRunAtMs: number | null;
  lastStatus: 'ok' | 'error' | 'running' | null;
  webhook?: { id: string; url?: string; hasSecret?: boolean };
};

export const MAX_WEBHOOK_HEADERS = 20;
const RESERVED_WEBHOOK_HEADERS = new Set([
  'x-rokbot-signature',
  'x-rokbot-signature-256',
  'content-length',
  'host',
]);

/**
 * Validates and normalizes outbound webhook custom HTTP headers.
 * Rejects CR/LF injection, invalid header names, reserved HMAC headers, and >20 entries.
 */
export function sanitizeWebhookHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_WEBHOOK_HEADERS) {
    throw new Error(`Too many custom webhook headers (max ${MAX_WEBHOOK_HEADERS})`);
  }
  const out: Record<string, string> = {};
  for (const [kRaw, vRaw] of entries) {
    const key = String(kRaw ?? '').trim();
    if (!key) continue;
    if (/[\r\n]/.test(key) || !/^[A-Za-z0-9-]+$/.test(key)) {
      throw new Error(`Invalid webhook header name: ${key.slice(0, 40)}`);
    }
    const val = String(vRaw ?? '');
    if (/[\r\n]/.test(val)) {
      throw new Error(`Invalid CR/LF characters in header value for ${key}`);
    }
    if (RESERVED_WEBHOOK_HEADERS.has(key.toLowerCase())) {
      throw new Error(`Reserved webhook header cannot be overridden: ${key}`);
    }
    out[key] = val;
  }
  return out;
}

export interface AutomationWebhookCredentialResult {
  automationId: string;
  webhookId: string;
  url: string;
  webhookUrl: string;
  targetUrl: string;
  headers: Record<string, string>;
  secret: string;
  key: string;
  header: string;
  hasSecret: true;
}

function formatPayloadContextSummary(ctx?: AutomationTriggerPayloadContext | string): string {
  if (!ctx) return '';
  let text = '';
  if (typeof ctx === 'string') {
    text = ctx.trim();
  } else if (ctx.parsed !== undefined && ctx.parsed !== null) {
    if (typeof ctx.parsed === 'object' && !Array.isArray(ctx.parsed) && Object.keys(ctx.parsed as Record<string, unknown>).length === 0) {
      text = (ctx.rawBody ?? '').trim();
    } else {
      text = JSON.stringify(ctx.parsed, null, 2);
    }
  } else if (typeof ctx.rawBody === 'string') {
    text = ctx.rawBody.trim();
  }
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') > MAX_WEBHOOK_PAYLOAD_BYTES) {
    text = Buffer.from(text, 'utf8').subarray(0, MAX_WEBHOOK_PAYLOAD_BYTES).toString('utf8');
  }
  return text;
}

export const DEFAULT_AUTOMATION_RUN_TIMEOUT_MS = 15 * 60_000;

interface InFlightAutomationRun {
  runId: string;
  automationId: string;
  agentId: string;
  name: string;
  trigger: string;
  startedAtMs: number;
  settled: boolean;
}

export type AutomationTriggerFn = (agentId: string, prompt: string, automationId: string) => Promise<string | void>;

function normalizeRunTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.max(1, Math.floor(timeoutMs));
  }
  return DEFAULT_AUTOMATION_RUN_TIMEOUT_MS;
}

export class AutomationScheduler {
  private timer: NodeJS.Timeout | null = null;
  private triggerFn: AutomationTriggerFn | null = null;
  private runTimeoutMs: number;
  private readonly inFlightRuns = new Map<string, Map<string, InFlightAutomationRun>>();
  private readonly latestRunIdByAutomation = new Map<string, string>();
  private readonly pendingLatestOutcome = new Map<string, { runId: string; status: 'ok' | 'error'; startedAtMs: number }>();

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    opts: { runTimeoutMs?: number } = {},
  ) {
    this.runTimeoutMs = normalizeRunTimeoutMs(opts.runTimeoutMs);
  }

  setRunTimeoutMs(timeoutMs: number): void {
    this.runTimeoutMs = normalizeRunTimeoutMs(timeoutMs);
  }

  setTriggerHandler(fn: AutomationTriggerFn): void {
    this.triggerFn = fn;
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.backfillMissingNextRuns();
    this.recoverOrphanedRunsOnStartup();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
  }

  private backfillMissingNextRuns(): void {
    if (!this.db.db.open) return;
    try {
      const rows = this.db.db
        .prepare(
          `SELECT id, cron, time_zone FROM automations
           WHERE enabled = 1
             AND (trigger_type IS NULL OR trigger_type = 'cron')
             AND next_run_at_ms IS NULL
             AND cron IS NOT NULL AND cron <> ''`,
        )
        .all() as Array<{ id: string; cron: string; time_zone: string | null }>;
      if (rows.length === 0) return;
      const now = Date.now();
      const update = this.db.db.prepare('UPDATE automations SET next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?');
      for (const row of rows) {
        const next = computeNextCronRunMs(String(row.cron), now, row.time_zone ? String(row.time_zone) : null);
        if (next !== null) update.run(next, now, String(row.id));
      }
    } catch {
      // best-effort backfill; scheduler still runs if table is unavailable
    }
  }

  private hasInFlightRun(automationId: string): boolean {
    const runs = this.inFlightRuns.get(automationId);
    return Boolean(runs && runs.size > 0);
  }

  private registerInFlightRun(run: InFlightAutomationRun): void {
    let bucket = this.inFlightRuns.get(run.automationId);
    if (!bucket) {
      bucket = new Map();
      this.inFlightRuns.set(run.automationId, bucket);
    }
    bucket.set(run.runId, run);
    this.latestRunIdByAutomation.set(run.automationId, run.runId);
    this.pendingLatestOutcome.delete(run.automationId);
  }

  private releaseInFlightRun(run: InFlightAutomationRun): boolean {
    if (run.settled) return false;
    run.settled = true;
    const bucket = this.inFlightRuns.get(run.automationId);
    if (bucket) {
      bucket.delete(run.runId);
      if (bucket.size === 0) this.inFlightRuns.delete(run.automationId);
    }
    return true;
  }

  private settleInFlightRun(
    run: InFlightAutomationRun,
    outcome: { status: 'succeeded' | 'failed'; errMsg?: string; outputPreview?: string; finishedAtMs?: number },
  ): boolean {
    if (!this.releaseInFlightRun(run)) return false;
    const finishedAtMs = outcome.finishedAtMs ?? Date.now();
    this.finishRun(
      run.runId,
      run.automationId,
      run.agentId,
      run.name,
      run.startedAtMs,
      outcome.status,
      outcome.errMsg,
      outcome.outputPreview,
      run.trigger,
      finishedAtMs,
    );
    const nextAutoStatus: 'ok' | 'error' = outcome.status === 'succeeded' ? 'ok' : 'error';
    const latestRunId = this.latestRunIdByAutomation.get(run.automationId);
    if (this.hasInFlightRun(run.automationId)) {
      if (latestRunId === run.runId) {
        this.pendingLatestOutcome.set(run.automationId, {
          runId: run.runId,
          status: nextAutoStatus,
          startedAtMs: run.startedAtMs,
        });
      }
      return true;
    }

    let finalOutcome: { status: 'ok' | 'error'; lastRunAt: number } | null = null;
    if (latestRunId === run.runId) {
      this.pendingLatestOutcome.delete(run.automationId);
      finalOutcome = { status: nextAutoStatus, lastRunAt: run.startedAtMs };
    } else {
      const pending = this.pendingLatestOutcome.get(run.automationId);
      if (pending && pending.runId === latestRunId) {
        this.pendingLatestOutcome.delete(run.automationId);
        finalOutcome = { status: pending.status, lastRunAt: pending.startedAtMs };
      }
    }

    if (finalOutcome && this.db.db.open) {
      try {
        this.db.db
          .prepare('UPDATE automations SET last_status = ?, updated_at_ms = ? WHERE id = ?')
          .run(finalOutcome.status, finishedAtMs, run.automationId);
        this.bus.publish(
          'automations',
          {
            agentId: run.agentId,
            automationId: run.automationId,
            lastRunAt: finalOutcome.lastRunAt,
            lastStatus: finalOutcome.status,
          },
          { agentId: run.agentId },
        );
      } catch {
        // ignore if DB closed or row deleted concurrently
      }
    }
    return true;
  }

  private isRunTrackedInMemory(automationId: string, runId: string): boolean {
    return Boolean(this.inFlightRuns.get(automationId)?.has(runId));
  }

  private recoverOrphanedRunsOnStartup(now = Date.now()): void {
    if (!this.db.db.open) return;
    try {
      const rows = this.db.db
        .prepare(
          `SELECT r.id, r.automation_id, r.agent_id, r.trigger, r.started_at_ms,
                  a.id AS existing_automation_id, a.name AS automation_name, a.last_run_at_ms
           FROM automation_runs r
           LEFT JOIN automations a ON a.id = r.automation_id
           WHERE r.status = 'running'`,
        )
        .all() as Array<{
        id: string;
        automation_id: string;
        agent_id: string;
        trigger: string | null;
        started_at_ms: number;
        existing_automation_id: string | null;
        automation_name: string | null;
        last_run_at_ms: number | null;
      }>;
      for (const row of rows) {
        const runId = String(row.id);
        const automationId = String(row.automation_id);
        if (this.isRunTrackedInMemory(automationId, runId)) continue;
        const agentId = String(row.agent_id);
        const name = row.automation_name ? String(row.automation_name) : 'Routine';
        const trigger = row.trigger ? String(row.trigger) : 'cron';
        const startedAtMs = Number(row.started_at_ms);
        const finished = this.finishRun(
          runId,
          automationId,
          agentId,
          name,
          startedAtMs,
          'failed',
          'Host restarted before routine run completed',
          undefined,
          trigger,
          now,
          { emitNotifications: false },
        );
        if (finished && row.existing_automation_id && !this.hasInFlightRun(automationId) && this.db.db.open) {
          const upd = this.db.db
            .prepare("UPDATE automations SET last_status = 'error', updated_at_ms = ? WHERE id = ? AND last_status = 'running'")
            .run(now, automationId);
          if (upd.changes > 0) {
            this.bus.publish(
              'automations',
              {
                agentId,
                automationId,
                lastRunAt: row.last_run_at_ms !== null && row.last_run_at_ms !== undefined ? Number(row.last_run_at_ms) : startedAtMs,
                lastStatus: 'error',
              },
              { agentId },
            );
          }
        }
      }
    } catch {
      // best-effort startup recovery
    }
  }

  private sweepStaleRunsInternal(now = Date.now()): { timedOutCount: number; timedOutAutomationIds: Set<string> } {
    const timedOutAutomationIds = new Set<string>();
    let timedOutCount = 0;
    const timeoutErr = `Routine run timed out after ${Math.round(this.runTimeoutMs / 1000)}s`;
    const cutoffMs = now - this.runTimeoutMs;

    // 1. Sweep tracked in-memory runs past timeout.
    const expiredRuns: InFlightAutomationRun[] = [];
    for (const bucket of this.inFlightRuns.values()) {
      for (const run of bucket.values()) {
        if (!run.settled && now - run.startedAtMs >= this.runTimeoutMs) {
          expiredRuns.push(run);
        }
      }
    }
    for (const run of expiredRuns) {
      if (this.settleInFlightRun(run, { status: 'failed', errMsg: timeoutErr, finishedAtMs: now })) {
        timedOutCount += 1;
        timedOutAutomationIds.add(run.automationId);
      }
    }

    // 2. Sweep stale DB-only 'running' rows not tracked in memory.
    if (!this.db.db.open) return { timedOutCount, timedOutAutomationIds };
    try {
      const staleRows = this.db.db
        .prepare(
          `SELECT r.id, r.automation_id, r.agent_id, r.trigger, r.started_at_ms,
                  a.id AS existing_automation_id, a.name AS automation_name, a.last_run_at_ms
           FROM automation_runs r
           LEFT JOIN automations a ON a.id = r.automation_id
           WHERE r.status = 'running' AND r.started_at_ms <= ?`,
        )
        .all(cutoffMs) as Array<{
        id: string;
        automation_id: string;
        agent_id: string;
        trigger: string | null;
        started_at_ms: number;
        existing_automation_id: string | null;
        automation_name: string | null;
        last_run_at_ms: number | null;
      }>;
      for (const row of staleRows) {
        const runId = String(row.id);
        const automationId = String(row.automation_id);
        if (this.isRunTrackedInMemory(automationId, runId)) continue;
        const agentId = String(row.agent_id);
        const name = row.automation_name ? String(row.automation_name) : 'Routine';
        const trigger = row.trigger ? String(row.trigger) : 'cron';
        const startedAtMs = Number(row.started_at_ms);
        const finished = this.finishRun(
          runId,
          automationId,
          agentId,
          name,
          startedAtMs,
          'failed',
          timeoutErr,
          undefined,
          trigger,
          now,
          { emitNotifications: Boolean(row.existing_automation_id) },
        );
        if (finished) {
          timedOutCount += 1;
          timedOutAutomationIds.add(automationId);
          if (row.existing_automation_id && !this.hasInFlightRun(automationId) && this.db.db.open) {
            const upd = this.db.db
              .prepare("UPDATE automations SET last_status = 'error', updated_at_ms = ? WHERE id = ? AND last_status = 'running'")
              .run(now, automationId);
            if (upd.changes > 0) {
              this.bus.publish(
                'automations',
                {
                  agentId,
                  automationId,
                  lastRunAt: row.last_run_at_ms !== null && row.last_run_at_ms !== undefined ? Number(row.last_run_at_ms) : startedAtMs,
                  lastStatus: 'error',
                },
                { agentId },
              );
            }
          }
        }
      }
    } catch {
      // ignore concurrent close
    }

    return { timedOutCount, timedOutAutomationIds };
  }

  sweepStaleRuns(now = Date.now()): number {
    return this.sweepStaleRunsInternal(now).timedOutCount;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private insertRun(automationId: string, agentId: string, trigger: string, status: string, startedAtMs: number): string {
    const runId = `run-${uuid().slice(0, 12)}`;
    if (this.db.db.open) {
      try {
        this.db.db
          .prepare(
            `INSERT INTO automation_runs (id, automation_id, agent_id, trigger, status, started_at_ms, finished_at_ms, duration_ms, error, output_preview)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '')`,
          )
          .run(runId, automationId, agentId, trigger, status, startedAtMs, status === 'running' ? null : startedAtMs, status === 'running' ? null : 0);
      } catch {
        // ignore concurrent close
      }
    }
    return runId;
  }

  private finishRun(
    runId: string,
    automationId: string,
    agentId: string,
    automationName: string,
    startedAtMs: number,
    status: 'succeeded' | 'failed',
    errMsg?: string,
    outputPreview?: string,
    trigger?: string,
    finishedAtMs = Date.now(),
    opts: { emitNotifications?: boolean } = {},
  ): boolean {
    if (!this.db.db.open) return false;
    const durationMs = Math.max(0, finishedAtMs - startedAtMs);
    const cleanPreview =
      typeof outputPreview === 'string' && outputPreview.trim()
        ? outputPreview.trim().replace(/\s+/g, ' ').slice(0, 240)
        : '';
    try {
      const res = this.db.db
        .prepare(
          "UPDATE automation_runs SET status = ?, finished_at_ms = ?, duration_ms = ?, error = ?, output_preview = ? WHERE id = ? AND status = 'running'",
        )
        .run(status, finishedAtMs, durationMs, errMsg ?? null, cleanPreview, runId);
      if (res.changes === 0) return false;
      const ag = this.db.getAgentRecord(agentId);
      if (status === 'failed' && ag && opts.emitNotifications !== false) {
        this.db.addTray({
          userId: ag.ownerUserId,
          agentId,
          category: 'automation_failure',
          severity: 'error',
          title: `Routine failed: ${automationName}`,
          body: errMsg || 'Execution failed',
          resourceId: automationId,
          actionLabel: 'Inspect',
          deepLink: `/agents/${agentId}/automations/${automationId}`,
        });
        this.bus.publish('tray', { trays: this.db.listTrays(ag.ownerUserId) }, { ownerUserId: ag.ownerUserId });
        const actRes = this.db.upsertAutomationFailureActivity({
          userId: ag.ownerUserId,
          agentId,
          automationId,
          runId,
          trigger: trigger ?? 'cron',
          title: `Routine failed: ${automationName}`,
          body: errMsg || 'Execution failed',
        });
        this.bus.publish(
          'activity-inbox',
          { action: actRes.action, itemId: actRes.id, agentId },
          { ownerUserId: ag.ownerUserId, agentId },
        );
      } else if (status === 'succeeded' && trigger === 'webhook' && ag) {
        const actItem = this.db.createActivityItem({
          userId: ag.ownerUserId,
          agentId,
          kind: 'webhook-completed',
          title: `Webhook completed: ${automationName}`,
          body: cleanPreview || 'Inbound webhook processed.',
          payload: { automationId, runId, trigger: 'webhook' },
        });
        this.bus.publish(
          'activity-inbox',
          { action: 'created', itemId: actItem.id, agentId },
          { ownerUserId: ag.ownerUserId, agentId },
        );
      }
      return true;
    } catch {
      // ignore concurrent DB cleanup
      return false;
    }
  }

  listRuns(automationId: string, query: { cursor?: string; limit?: number } = {}) {
    const limit = Math.min(200, Math.max(1, Number(query.limit ?? 30) || 30));
    const cursor = Number(query.cursor ?? 0) || 0;
    const totalRow = this.db.db
      .prepare('SELECT COUNT(*) AS c FROM automation_runs WHERE automation_id = ?')
      .get(automationId) as { c: number } | undefined;
    const total = Number(totalRow?.c ?? 0);
    const rows = this.db.db
      .prepare('SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at_ms DESC LIMIT ? OFFSET ?')
      .all(automationId, limit, cursor) as Record<string, unknown>[];
    const runs = rows.map((r) => ({
      id: String(r.id),
      automationId: String(r.automation_id),
      agentId: String(r.agent_id),
      trigger: String(r.trigger ?? 'cron'),
      status: String(r.status ?? 'succeeded'),
      startedAtMs: Number(r.started_at_ms),
      finishedAtMs: r.finished_at_ms !== null && r.finished_at_ms !== undefined ? Number(r.finished_at_ms) : null,
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      error: r.error ? String(r.error) : null,
      outputPreview: String(r.output_preview ?? ''),
      entryId: r.entry_id ? String(r.entry_id) : null,
    }));
    const nextCursor = cursor + runs.length < total ? String(cursor + runs.length) : null;
    return { ok: true, runs, nextCursor, total };
  }

  async tick(now = Date.now()): Promise<number> {
    if (!this.db.db.open) return 0;
    const { timedOutAutomationIds } = this.sweepStaleRunsInternal(now);
    const due = this.db.db
      .prepare(
        `SELECT * FROM automations
         WHERE enabled = 1
           AND (trigger_type IS NULL OR trigger_type = 'cron')
           AND next_run_at_ms IS NOT NULL
           AND next_run_at_ms <= ?`,
      )
      .all(now) as Record<string, unknown>[];

    let ran = 0;
    for (const row of due) {
      const id = String(row.id);
      const agentId = String(row.agent_id);
      const name = String(row.name ?? 'Routine');
      const cron = String(row.cron);
      const timeZone = row.time_zone ? String(row.time_zone) : null;
      const prompt = String(row.prompt);
      const nextRunAtMs = computeNextCronRunMs(cron, now, timeZone);
      if (this.hasInFlightRun(id) || timedOutAutomationIds.has(id)) {
        this.db.db
          .prepare('UPDATE automations SET next_run_at_ms = ?, updated_at_ms = ? WHERE id = ?')
          .run(nextRunAtMs, now, id);
        continue;
      }
      this.db.db
        .prepare('UPDATE automations SET last_run_at_ms = ?, next_run_at_ms = ?, last_status = ?, updated_at_ms = ? WHERE id = ?')
        .run(now, nextRunAtMs, this.triggerFn ? 'running' : 'ok', now, id);
      const runId = this.insertRun(id, agentId, 'cron', this.triggerFn ? 'running' : 'succeeded', now);
      this.bus.publish(
        'automations',
        { agentId, automationId: id, lastRunAt: now, nextRunAt: nextRunAtMs, lastStatus: this.triggerFn ? 'running' : 'ok' },
        { agentId },
      );
      ran++;
      if (this.triggerFn) {
        const run: InFlightAutomationRun = {
          runId,
          automationId: id,
          agentId,
          name,
          trigger: 'cron',
          startedAtMs: now,
          settled: false,
        };
        this.registerInFlightRun(run);
        let triggerPromise: Promise<string | void>;
        try {
          triggerPromise = Promise.resolve(this.triggerFn(agentId, prompt, id));
        } catch (err) {
          triggerPromise = Promise.reject(err);
        }
        void triggerPromise.then(
          (preview) => {
            this.settleInFlightRun(run, {
              status: 'succeeded',
              outputPreview: typeof preview === 'string' ? preview : undefined,
            });
          },
          (err) => {
            this.settleInFlightRun(run, {
              status: 'failed',
              errMsg: err instanceof Error ? err.message : String(err),
            });
          },
        );
      }
    }
    return ran;
  }

  listForAgent(agentId: string) {
    const rows = this.db.db
      .prepare('SELECT * FROM automations WHERE agent_id = ? ORDER BY created_at_ms ASC')
      .all(agentId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAutomation(r));
  }

  listAll(ownerUserId?: string) {
    const rows = ownerUserId
      ? (this.db.db
          .prepare(
            'SELECT a.* FROM automations a JOIN agents g ON g.id = a.agent_id WHERE g.owner_user_id = ? ORDER BY a.created_at_ms ASC',
          )
          .all(ownerUserId) as Record<string, unknown>[])
      : (this.db.db.prepare('SELECT * FROM automations ORDER BY created_at_ms ASC').all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapAutomation(r));
  }

  private ensureInboundWebhookRow(agentId: string, automationId: string, name: string): { id: string; secret: string } {
    const auto = this.db.db
      .prepare('SELECT webhook_id FROM automations WHERE id = ? AND agent_id = ?')
      .get(automationId, agentId) as { webhook_id?: string | null } | undefined;
    if (auto?.webhook_id) {
      const byId = this.db.db
        .prepare('SELECT id, secret FROM webhooks WHERE id = ?')
        .get(auto.webhook_id) as { id: string; secret: string } | undefined;
      if (byId) return byId;
    }
    const byAuto = this.db.db
      .prepare('SELECT id, secret FROM webhooks WHERE automation_id = ?')
      .get(automationId) as { id: string; secret: string } | undefined;
    if (byAuto) {
      this.db.db.prepare('UPDATE automations SET webhook_id = ? WHERE id = ?').run(byAuto.id, automationId);
      return byAuto;
    }

    const now = Date.now();
    const webhookId = uuid();
    const secret = randomBytes(32).toString('hex');
    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO webhooks (id, agent_id, automation_id, name, direction, target_url, secret, enabled, created_at_ms)
           VALUES (?, ?, ?, ?, 'inbound', '', ?, 1, ?)`,
        )
        .run(webhookId, agentId, automationId, `${name} webhook`, secret, now);
      this.db.db.prepare('UPDATE automations SET webhook_id = ? WHERE id = ?').run(webhookId, automationId);
    });
    tx();
    return { id: webhookId, secret };
  }

  createAutomation(
    agentId: string,
    input: {
      name: string;
      triggerType?: AutomationTriggerType;
      schedule?: { kind?: string; cron?: string; timeZone?: string };
      cron?: string;
      timeZone?: string;
      scheduleMeta?: Record<string, unknown>;
      triggerPresentation?: string;
      triggerDescription?: string;
      eventTrigger?: Record<string, unknown>;
      deliveryTarget?: string;
      prompt: string;
      enabled?: boolean;
    },
  ) {
    const now = Date.now();
    const id = uuid();
    const rawKind = input.triggerType ?? input.schedule?.kind;
    const triggerType: AutomationTriggerType =
      rawKind === 'webhook' || rawKind === 'event' || rawKind === 'manual' ? rawKind : 'cron';
    const webhookId = triggerType === 'webhook' ? uuid() : null;
    const secret = triggerType === 'webhook' ? randomBytes(32).toString('hex') : '';
    const cron = triggerType === 'cron' ? String(input.cron ?? input.schedule?.cron ?? '').trim() : '';
    const explicitTimeZone = (input.timeZone ?? input.schedule?.timeZone)?.trim();
    const ownerUserId = this.db.getAgentRecord(agentId)?.ownerUserId;
    const ownerTimeZone = ownerUserId ? this.db.getHostSettings(ownerUserId).userTimeZone?.trim() : undefined;
    const timeZone = triggerType === 'cron' ? (explicitTimeZone || ownerTimeZone || null) : (explicitTimeZone || null);
    if (triggerType === 'cron' && (!cron || !isValidCron(cron))) {
      throw badRequest('invalid cron expression');
    }
    const enabled = input.enabled !== false;
    const nextRunAtMs = triggerType === 'cron' && enabled ? computeNextCronRunMs(cron, now, timeZone) : null;

    const tx = this.db.db.transaction(() => {
      if (webhookId) {
        this.db.db
          .prepare(
            `INSERT INTO webhooks (id, agent_id, automation_id, name, direction, target_url, secret, enabled, created_at_ms)
             VALUES (?, ?, ?, ?, 'inbound', '', ?, 1, ?)`,
          )
          .run(webhookId, agentId, id, `${input.name} webhook`, secret, now);
      }
      this.db.db
        .prepare(
          `INSERT INTO automations (
             id, agent_id, name, trigger_type, cron, time_zone, schedule_meta_json,
             trigger_presentation, trigger_description, event_trigger_json, delivery_target,
             enabled, prompt, last_run_at_ms, next_run_at_ms, last_status, webhook_id, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?)`,
        )
        .run(
          id,
          agentId,
          input.name,
          triggerType,
          cron,
          timeZone,
          input.scheduleMeta ? JSON.stringify(input.scheduleMeta) : null,
          input.triggerPresentation ?? null,
          input.triggerDescription ?? null,
          input.eventTrigger ? JSON.stringify(input.eventTrigger) : null,
          input.deliveryTarget ?? null,
          enabled ? 1 : 0,
          input.prompt,
          nextRunAtMs,
          webhookId,
          now,
          now,
        );
    });
    tx();

    const created = this.getAutomation(agentId, id)!;
    this.bus.publish('automations', { agentId, automationId: id }, { agentId });
    return created;
  }

  updateAutomation(
    agentId: string,
    automationId: string,
    patch: {
      name?: string;
      triggerType?: AutomationTriggerType;
      schedule?: { kind?: string; cron?: string; timeZone?: string };
      cron?: string;
      timeZone?: string;
      scheduleMeta?: Record<string, unknown>;
      triggerPresentation?: string;
      triggerDescription?: string;
      eventTrigger?: Record<string, unknown>;
      deliveryTarget?: string;
      prompt?: string;
      enabled?: boolean;
    },
  ) {
    const cur = this.getAutomation(agentId, automationId);
    if (!cur) return null;
    const now = Date.now();
    const rawKind = patch.triggerType ?? patch.schedule?.kind;
    const nextTriggerType: AutomationTriggerType =
      rawKind === 'webhook' || rawKind === 'event' || rawKind === 'manual' || rawKind === 'cron'
        ? rawKind
        : cur.triggerType;
    const explicitTimeZone = (patch.timeZone ?? patch.schedule?.timeZone)?.trim();
    const existingTimeZone = cur.timeZone?.trim();
    const ownerUserId =
      nextTriggerType === 'cron' && !explicitTimeZone && !existingTimeZone
        ? this.db.getAgentRecord(agentId)?.ownerUserId
        : undefined;
    const ownerTimeZone = ownerUserId ? this.db.getHostSettings(ownerUserId).userTimeZone?.trim() : undefined;
    const nextTimeZone = explicitTimeZone || existingTimeZone || ownerTimeZone || null;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;
    let nextCron = '';
    let nextRunAtMs: number | null = null;
    if (nextTriggerType !== 'cron') {
      nextCron = '';
      nextRunAtMs = null;
      if (nextTriggerType === 'webhook') {
        this.ensureInboundWebhookRow(agentId, automationId, patch.name ?? cur.name);
      }
    } else {
      const candidateCron = patch.cron !== undefined ? patch.cron : patch.schedule?.cron !== undefined ? patch.schedule.cron : cur.cron;
      nextCron = candidateCron.trim();
      if (!nextCron || !isValidCron(nextCron)) {
        throw badRequest('invalid cron expression');
      }
      if (!nextEnabled) {
        nextRunAtMs = null;
      } else if (
        patch.cron !== undefined ||
        patch.schedule?.cron !== undefined ||
        patch.timeZone !== undefined ||
        cur.triggerType !== 'cron' ||
        !cur.enabled ||
        cur.nextRunAtMs === null
      ) {
        nextRunAtMs = computeNextCronRunMs(nextCron, now, nextTimeZone);
      } else {
        nextRunAtMs = cur.nextRunAtMs ?? computeNextCronRunMs(nextCron, now, nextTimeZone);
      }
    }

    this.db.db
      .prepare(
        `UPDATE automations
         SET name = ?, trigger_type = ?, cron = ?, time_zone = ?,
             schedule_meta_json = COALESCE(?, schedule_meta_json),
             trigger_presentation = COALESCE(?, trigger_presentation),
             trigger_description = COALESCE(?, trigger_description),
             event_trigger_json = COALESCE(?, event_trigger_json),
             delivery_target = COALESCE(?, delivery_target),
             prompt = ?, enabled = ?, next_run_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND agent_id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        nextTriggerType,
        nextCron,
        nextTimeZone,
        patch.scheduleMeta !== undefined ? JSON.stringify(patch.scheduleMeta) : null,
        patch.triggerPresentation ?? null,
        patch.triggerDescription ?? null,
        patch.eventTrigger !== undefined ? JSON.stringify(patch.eventTrigger) : null,
        patch.deliveryTarget ?? null,
        patch.prompt ?? cur.prompt,
        nextEnabled ? 1 : 0,
        nextRunAtMs,
        now,
        automationId,
        agentId,
      );
    this.bus.publish('automations', { agentId, automationId }, { agentId });
    return this.getAutomation(agentId, automationId);
  }

  deleteAutomation(agentId: string, automationId: string): boolean {
    const tx = this.db.db.transaction(() => {
      const now = Date.now();
      this.db.db
        .prepare(
          `UPDATE automation_runs
           SET status = 'failed', finished_at_ms = ?, duration_ms = CASE WHEN ? > started_at_ms THEN ? - started_at_ms ELSE 0 END, error = 'Automation deleted'
           WHERE automation_id = ? AND status = 'running'`,
        )
        .run(now, now, now, automationId);
      this.db.db.prepare('DELETE FROM webhooks WHERE automation_id = ?').run(automationId);
      return this.db.db.prepare('DELETE FROM automations WHERE id = ? AND agent_id = ?').run(automationId, agentId);
    });
    const res = tx();
    if (res.changes > 0) {
      this.inFlightRuns.delete(automationId);
      this.latestRunIdByAutomation.delete(automationId);
      this.pendingLatestOutcome.delete(automationId);
      this.bus.publish('automations', { agentId, automationId, deleted: true }, { agentId });
      return true;
    }
    return false;
  }

  getAutomation(agentId: string, automationId: string) {
    const r = this.db.db
      .prepare('SELECT * FROM automations WHERE id = ? AND agent_id = ?')
      .get(automationId, agentId) as Record<string, unknown> | undefined;
    return r ? this.mapAutomation(r) : null;
  }

  private readWebhookMeta(webhookId: string): { targetUrl: string; headers: Record<string, string> } {
    try {
      const row = this.db.db
        .prepare('SELECT target_url, headers_json FROM webhooks WHERE id = ?')
        .get(webhookId) as { target_url?: string; headers_json?: string } | undefined;
      const targetUrl = typeof row?.target_url === 'string' ? row.target_url : '';
      let headers: Record<string, string> = {};
      if (typeof row?.headers_json === 'string' && row.headers_json.trim()) {
        try {
          headers = sanitizeWebhookHeaders(JSON.parse(row.headers_json));
        } catch {
          headers = {};
        }
      }
      return { targetUrl, headers };
    } catch {
      return { targetUrl: '', headers: {} };
    }
  }

  getWebhookCredential(agentId: string, automationId: string): AutomationWebhookCredentialResult | null {
    const auto = this.db.db
      .prepare('SELECT id, name FROM automations WHERE id = ? AND agent_id = ?')
      .get(automationId, agentId) as { id: string; name: string } | undefined;
    if (!auto) return null;
    const hook = this.ensureInboundWebhookRow(agentId, automationId, auto.name);
    const meta = this.readWebhookMeta(hook.id);
    const url = `/webhooks/trigger/${hook.id}`;
    return {
      automationId,
      webhookId: hook.id,
      url,
      webhookUrl: url,
      targetUrl: meta.targetUrl,
      headers: meta.headers,
      secret: hook.secret,
      key: hook.secret,
      header: `Authorization: Bearer ${hook.secret}`,
      hasSecret: true,
    };
  }

  updateWebhookConfig(
    agentId: string,
    automationId: string,
    patch: { targetUrl?: string; headers?: Record<string, string>; rotateSecret?: boolean },
  ): AutomationWebhookCredentialResult | null {
    const auto = this.db.db
      .prepare('SELECT id, name FROM automations WHERE id = ? AND agent_id = ?')
      .get(automationId, agentId) as { id: string; name: string } | undefined;
    if (!auto) return null;
    const hook = this.ensureInboundWebhookRow(agentId, automationId, auto.name);
    const current = this.readWebhookMeta(hook.id);

    let nextTargetUrl = current.targetUrl;
    if (patch.targetUrl !== undefined) {
      const trimmed = patch.targetUrl.trim();
      if (trimmed) {
        let parsed: URL;
        try {
          parsed = new URL(trimmed);
        } catch {
          throw new Error('targetUrl must be a valid http(s) URL');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('targetUrl must use http:// or https://');
        }
      }
      nextTargetUrl = trimmed;
    }

    const nextHeaders =
      patch.headers !== undefined ? sanitizeWebhookHeaders(patch.headers) : current.headers;
    const nextSecret = patch.rotateSecret ? randomBytes(32).toString('hex') : hook.secret;

    this.db.db
      .prepare('UPDATE webhooks SET target_url = ?, headers_json = ?, secret = ? WHERE id = ?')
      .run(nextTargetUrl, JSON.stringify(nextHeaders), nextSecret, hook.id);

    const url = `/webhooks/trigger/${hook.id}`;
    return {
      automationId,
      webhookId: hook.id,
      url,
      webhookUrl: url,
      targetUrl: nextTargetUrl,
      headers: nextHeaders,
      secret: nextSecret,
      key: nextSecret,
      header: `Authorization: Bearer ${nextSecret}`,
      hasSecret: true,
    };
  }

  rotateWebhookSecret(agentId: string, automationId: string): AutomationWebhookCredentialResult | null {
    return this.updateWebhookConfig(agentId, automationId, { rotateSecret: true });
  }

  async triggerNow(
    agentId: string,
    automationId: string,
    payloadContext?: AutomationTriggerPayloadContext | string,
    triggerLabel?: string,
  ): Promise<boolean> {
    const auto = this.getAutomation(agentId, automationId);
    if (!auto) return false;
    const now = Date.now();
    const payloadSummary = formatPayloadContextSummary(payloadContext);
    const effectivePrompt = payloadSummary
      ? `${auto.prompt}\n\n[Inbound Webhook Payload]\n${payloadSummary}`
      : auto.prompt;

    const initialStatus = this.triggerFn ? 'running' : 'ok';
    const trig = triggerLabel ?? (payloadSummary ? 'webhook' : 'manual');
    const runId = this.insertRun(automationId, agentId, trig, this.triggerFn ? 'running' : 'succeeded', now);
    this.db.db
      .prepare('UPDATE automations SET last_run_at_ms = ?, last_status = ?, updated_at_ms = ? WHERE id = ?')
      .run(now, initialStatus, now, automationId);
    this.bus.publish('automations', { agentId, automationId, lastRunAt: now, lastStatus: initialStatus }, { agentId });

    if (this.triggerFn) {
      const run: InFlightAutomationRun = {
        runId,
        automationId,
        agentId,
        name: auto.name,
        trigger: trig,
        startedAtMs: now,
        settled: false,
      };
      this.registerInFlightRun(run);
      let triggerPromise: Promise<string | void>;
      try {
        triggerPromise = Promise.resolve(this.triggerFn(agentId, effectivePrompt, automationId));
      } catch (err) {
        triggerPromise = Promise.reject(err);
      }
      // Prevent unhandled rejections if the underlying trigger rejects after a timeout settles the race.
      triggerPromise.catch(() => {});
      let timeoutHandle: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(`Routine run timed out after ${Math.round(this.runTimeoutMs / 1000)}s`));
        }, this.runTimeoutMs);
        timeoutHandle.unref?.();
      });
      try {
        const preview = await Promise.race([triggerPromise, timeoutPromise]);
        this.settleInFlightRun(run, {
          status: 'succeeded',
          outputPreview: typeof preview === 'string' ? preview : undefined,
        });
      } catch (err) {
        this.settleInFlightRun(run, {
          status: 'failed',
          errMsg: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    } else if (trig === 'webhook') {
      const ag = this.db.getAgentRecord(agentId);
      if (ag) {
        const actItem = this.db.createActivityItem({
          userId: ag.ownerUserId,
          agentId,
          kind: 'webhook-completed',
          title: `Webhook completed: ${auto.name}`,
          body: 'Inbound webhook processed.',
          payload: { automationId, runId, trigger: 'webhook' },
        });
        this.bus.publish(
          'activity-inbox',
          { action: 'created', itemId: actItem.id, agentId },
          { ownerUserId: ag.ownerUserId, agentId },
        );
      }
    }
    return true;
  }

  async deliverOutboundWebhook(webhookId: string, eventName: string, payload: unknown): Promise<{ delivered: boolean; status?: number }> {
    const row = this.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
      | Record<string, unknown>
      | undefined;
    if (!row || !row.enabled || !row.target_url) return { delivered: false };
    const body = JSON.stringify({ event: eventName, payload, timestampMs: Date.now() });
    const sig = signWebhookHmac(String(row.secret), body);
    let customHeaders: Record<string, string> = {};
    if (typeof row.headers_json === 'string' && row.headers_json.trim()) {
      try {
        customHeaders = sanitizeWebhookHeaders(JSON.parse(row.headers_json));
      } catch {
        customHeaders = {};
      }
    }
    try {
      const res = await fetchWithTransientRetry(
        globalThis.fetch,
        String(row.target_url),
        {
          method: 'POST',
          headers: {
            ...customHeaders,
            'Content-Type': 'application/json',
            'x-rokbot-signature-256': `sha256=${sig}`,
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        },
        { delaysMs: [350] },
      );
      this.db.db
        .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
        .run(Date.now(), res.status, webhookId);
      return { delivered: res.ok, status: res.status };
    } catch {
      this.db.db
        .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = ? WHERE id = ?')
        .run(Date.now(), 0, webhookId);
      return { delivered: false, status: 0 };
    }
  }

  private mapAutomation(r: Record<string, unknown>): AutomationSummaryRecord {
    const rawType = String(r.trigger_type ?? 'cron');
    const triggerType: AutomationTriggerType =
      rawType === 'webhook' || rawType === 'event' || rawType === 'manual' ? rawType : 'cron';
    const cron = String(r.cron ?? '');
    const timeZone = r.time_zone ? String(r.time_zone) : undefined;
    let scheduleMeta: Record<string, unknown> | undefined;
    let eventTrigger: Record<string, unknown> | undefined;
    try {
      if (typeof r.schedule_meta_json === 'string' && r.schedule_meta_json) {
        scheduleMeta = JSON.parse(r.schedule_meta_json) as Record<string, unknown>;
      }
    } catch {
      scheduleMeta = undefined;
    }
    try {
      if (typeof r.event_trigger_json === 'string' && r.event_trigger_json) {
        eventTrigger = JSON.parse(r.event_trigger_json) as Record<string, unknown>;
      }
    } catch {
      eventTrigger = undefined;
    }
    const lastStatus =
      r.last_status === 'ok' || r.last_status === 'error' || r.last_status === 'running'
        ? (r.last_status as 'ok' | 'error' | 'running')
        : null;
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      name: String(r.name),
      triggerType,
      schedule: { kind: triggerType, ...(cron ? { cron } : {}), ...(timeZone ? { timeZone } : {}) },
      cron,
      ...(timeZone ? { timeZone } : {}),
      ...(scheduleMeta ? { scheduleMeta } : {}),
      ...(r.trigger_presentation ? { triggerPresentation: String(r.trigger_presentation) } : {}),
      ...(r.trigger_description ? { triggerDescription: String(r.trigger_description) } : {}),
      ...(eventTrigger ? { eventTrigger } : {}),
      ...(r.delivery_target ? { deliveryTarget: String(r.delivery_target) } : {}),
      enabled: Boolean(r.enabled),
      prompt: String(r.prompt),
      ...(r.last_run_at_ms !== null && r.last_run_at_ms !== undefined
        ? { lastRunAt: Number(r.last_run_at_ms), lastRunAtMs: Number(r.last_run_at_ms) }
        : { lastRunAtMs: null }),
      ...(r.next_run_at_ms !== null && r.next_run_at_ms !== undefined
        ? { nextRunAt: Number(r.next_run_at_ms), nextRunAtMs: Number(r.next_run_at_ms) }
        : { nextRunAtMs: null }),
      lastStatus,
      webhook: r.webhook_id
        ? { id: String(r.webhook_id), url: `/webhooks/trigger/${String(r.webhook_id)}`, hasSecret: true }
        : undefined,
    };
  }
}
