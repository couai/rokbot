import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';
import { readBoundedResponseText, type DnsLookupFn } from '../../util/ssrf.js';
import type { FetchLike } from '../providers/types.js';
import {
  backfillMissingNextRuns,
  deleteAutomation,
  findAutomation,
  insertAutomation,
  listAgentAutomations,
  listAllAutomations,
  listDueAutomations,
  mapAutomation,
  updateAutomation,
} from './automations.js';
import { computeNextCronRunMs } from './cron.js';
import { finishRun, insertRun, listRuns, publishRunOutcome, publishWebhookCompletion } from './run-history.js';
import { recoverUntrackedRuns } from './run-recovery.js';
import {
  normalizeUnattendedPolicy,
  type AutomationRunContext,
  type AutomationSummaryRecord,
  type AutomationTriggerFn,
  type AutomationTriggerPayloadContext,
  type AutomationTriggerType,
  type AutomationUnattendedPolicy,
  type AutomationWebhookCredentialResult,
  type PluginScheduleFireHandler,
} from './types.js';
import {
  ensureInboundWebhookRow,
  findWebhookAutomation,
  formatPayloadContextSummary,
  prepareOutboundWebhook,
  readWebhookMeta,
  recordWebhookDelivery,
  updateWebhookConfig,
  webhookCredential,
  type WebhookConfigPatch,
} from './webhooks.js';

export const DEFAULT_AUTOMATION_RUN_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_LATEST_RUN_ENTRIES = 1000;
const MAX_WEBHOOK_RESPONSE_BYTES = 8192;

interface InFlightAutomationRun {
  runId: string;
  automationId: string;
  agentId: string;
  name: string;
  trigger: string;
  startedAtMs: number;
  settled: boolean;
}

function normalizeRunTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.max(1, Math.floor(timeoutMs));
  }
  return DEFAULT_AUTOMATION_RUN_TIMEOUT_MS;
}

export class AutomationScheduler {
  private timer: NodeJS.Timeout | null = null;
  private triggerFn: AutomationTriggerFn | null = null;
  private pluginScheduleHandler: PluginScheduleFireHandler | null = null;
  private runTimeoutCleanupFn: ((run: { runId: string; automationId: string; agentId: string }) => void) | null = null;
  private runTimeoutMs: number;
  private readonly maxLatestRunEntries: number;
  private readonly inFlightRuns = new Map<string, Map<string, InFlightAutomationRun>>();
  private readonly latestRunIdByAutomation = new Map<string, string>();
  private readonly pendingLatestOutcome = new Map<string, { runId: string; status: 'ok' | 'error'; startedAtMs: number }>();
  private tickInFlight = false;

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    opts: { runTimeoutMs?: number; maxLatestRunEntries?: number } = {},
  ) {
    this.runTimeoutMs = normalizeRunTimeoutMs(opts.runTimeoutMs);
    this.maxLatestRunEntries =
      typeof opts.maxLatestRunEntries === 'number' && Number.isFinite(opts.maxLatestRunEntries)
        ? Math.max(1, Math.floor(opts.maxLatestRunEntries))
        : DEFAULT_MAX_LATEST_RUN_ENTRIES;
  }

  getRunTimeoutMs(): number {
    return this.runTimeoutMs;
  }

  setRunTimeoutMs(timeoutMs: number): void {
    this.runTimeoutMs = normalizeRunTimeoutMs(timeoutMs);
  }

  setRunTimeoutCleanupHandler(
    fn: ((run: { runId: string; automationId: string; agentId: string }) => void) | null,
  ): void {
    this.runTimeoutCleanupFn = fn;
  }

  setTriggerHandler(fn: AutomationTriggerFn): void {
    this.triggerFn = fn;
  }

  setPluginScheduleHandler(fn: PluginScheduleFireHandler | null): void {
    this.pluginScheduleHandler = fn;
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
    backfillMissingNextRuns(this.db);
  }

  private hasInFlightRun(automationId: string): boolean {
    const runs = this.inFlightRuns.get(automationId);
    return Boolean(runs && runs.size > 0);
  }

  private pruneLatestRunTracking(): void {
    for (const automationId of this.latestRunIdByAutomation.keys()) {
      if (!this.hasInFlightRun(automationId)) {
        this.latestRunIdByAutomation.delete(automationId);
        this.pendingLatestOutcome.delete(automationId);
      }
    }
    for (const automationId of this.pendingLatestOutcome.keys()) {
      if (!this.hasInFlightRun(automationId)) {
        this.pendingLatestOutcome.delete(automationId);
      }
    }
    while (this.latestRunIdByAutomation.size > this.maxLatestRunEntries) {
      const oldestKey = this.latestRunIdByAutomation.keys().next().value;
      if (oldestKey === undefined) break;
      this.latestRunIdByAutomation.delete(oldestKey);
      this.pendingLatestOutcome.delete(oldestKey);
    }
  }

  private registerInFlightRun(run: InFlightAutomationRun): void {
    let bucket = this.inFlightRuns.get(run.automationId);
    if (!bucket) {
      bucket = new Map();
      this.inFlightRuns.set(run.automationId, bucket);
    }
    bucket.set(run.runId, run);
    this.latestRunIdByAutomation.delete(run.automationId);
    this.latestRunIdByAutomation.set(run.automationId, run.runId);
    this.pendingLatestOutcome.delete(run.automationId);
    if (this.latestRunIdByAutomation.size > this.maxLatestRunEntries) {
      this.pruneLatestRunTracking();
    }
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
    let automationExists = false;
    if (this.db.db.open) {
      try {
        automationExists = Boolean(findAutomation(this.db, run.agentId, run.automationId));
      } catch {
        automationExists = false;
      }
    }
    if (!automationExists) {
      this.latestRunIdByAutomation.delete(run.automationId);
      this.pendingLatestOutcome.delete(run.automationId);
      return false;
    }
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

    this.latestRunIdByAutomation.delete(run.automationId);
    this.pendingLatestOutcome.delete(run.automationId);
    if (finalOutcome) publishRunOutcome(this.db, this.bus, run, finalOutcome, finishedAtMs);
    return true;
  }

  private isRunTrackedInMemory(automationId: string, runId: string): boolean {
    return Boolean(this.inFlightRuns.get(automationId)?.has(runId));
  }

  private recoverOrphanedRunsOnStartup(now = Date.now()): void {
    recoverUntrackedRuns(this.db, this.bus, now, {
      isTracked: (id, runId) => this.isRunTrackedInMemory(id, runId),
      hasInFlight: (id) => this.hasInFlightRun(id),
      finishRun: (...args) => this.finishRun(...args),
    });
  }

  private sweepStaleRunsInternal(now = Date.now()): { timedOutCount: number; timedOutAutomationIds: Set<string> } {
    const timedOutAutomationIds = new Set<string>();
    let timedOutCount = 0;
    const timeoutErr = `run_timeout: Routine run timed out after ${Math.round(this.runTimeoutMs / 1000)}s`;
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
        this.runTimeoutCleanupFn?.({ runId: run.runId, automationId: run.automationId, agentId: run.agentId });
      }
    }

    // 2. Sweep stale DB-only 'running' rows not tracked in memory.
    timedOutCount += recoverUntrackedRuns(this.db, this.bus, now, {
      isTracked: (id, runId) => this.isRunTrackedInMemory(id, runId),
      hasInFlight: (id) => this.hasInFlightRun(id),
      finishRun: (...args) => this.finishRun(...args),
      onRunTimedOut: (timedOutRun) => this.runTimeoutCleanupFn?.(timedOutRun),
    }, { cutoffMs, timeoutErr, timedOutAutomationIds });

    this.pruneLatestRunTracking();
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
    return insertRun(this.db, automationId, agentId, trigger, status, startedAtMs);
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
    return finishRun(this.db, this.bus, {
      runId, automationId, agentId, automationName, startedAtMs,
      status, errMsg, outputPreview, trigger, finishedAtMs, opts,
    });
  }

  listRuns(automationId: string, query: { cursor?: string; limit?: number } = {}) {
    return listRuns(this.db, automationId, query);
  }

  async tick(now = Date.now()): Promise<number> {
    if (!this.db.db.open || this.tickInFlight) return 0;
    this.tickInFlight = true;
    try {
      const { timedOutAutomationIds } = this.sweepStaleRunsInternal(now);
      const due = listDueAutomations(this.db, now);

      let ran = 0;
      for (const row of due) {
        const id = String(row.id);
        const agentId = String(row.agent_id);
        const name = String(row.name ?? 'Routine');
        const triggerType = String(row.trigger_type ?? 'cron');
        const cron = String(row.cron ?? '');
        const timeZone = row.time_zone ? String(row.time_zone) : null;
        const prompt = String(row.prompt);

        if (triggerType === 'plugin') {
          const pluginId = String(row.plugin_id ?? '').trim();
          const isOneShot = !cron;
          const nextRunAtMs = isOneShot ? null : computeNextCronRunMs(cron, now, timeZone);
          const nextEnabled = isOneShot ? 0 : 1;
          if (this.hasInFlightRun(id) || timedOutAutomationIds.has(id)) {
            this.db.db
              .prepare('UPDATE automations SET next_run_at_ms = ?, enabled = ?, updated_at_ms = ? WHERE id = ?')
              .run(nextRunAtMs, nextEnabled, now, id);
            continue;
          }
          if (!this.pluginScheduleHandler || !pluginId) {
            const nextAutoStatus = pluginId ? 'ok' : 'error';
            const nextRunStatus = pluginId ? 'succeeded' : 'failed';
            this.db.db
              .prepare(
                'UPDATE automations SET last_run_at_ms = ?, next_run_at_ms = ?, enabled = ?, last_status = ?, updated_at_ms = ? WHERE id = ?',
              )
              .run(now, nextRunAtMs, nextEnabled, nextAutoStatus, now, id);
            const skippedRunId = this.insertRun(id, agentId, 'plugin', nextRunStatus, now);
            if (!pluginId && this.db.db.open) {
              try {
                this.db.db
                  .prepare('UPDATE automation_runs SET error = ? WHERE id = ?')
                  .run('Missing pluginId for plugin schedule', skippedRunId);
              } catch {
                // ignore concurrent close
              }
            }
            continue;
          }
          this.db.db
            .prepare(
              'UPDATE automations SET last_run_at_ms = ?, next_run_at_ms = ?, enabled = ?, last_status = ?, updated_at_ms = ? WHERE id = ?',
            )
            .run(now, nextRunAtMs, nextEnabled, 'running', now, id);
          const runId = this.insertRun(id, agentId, 'plugin', 'running', now);
          ran++;
          let payload: Record<string, unknown> = {};
          try {
            if (typeof row.plugin_payload_json === 'string' && row.plugin_payload_json) {
              const parsed = JSON.parse(row.plugin_payload_json);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                payload = parsed as Record<string, unknown>;
              }
            }
          } catch {
            payload = {};
          }
          const ownerUserId = this.db.getAgentRecord(agentId)?.ownerUserId ?? '';
          const run: InFlightAutomationRun = {
            runId,
            automationId: id,
            agentId,
            name,
            trigger: 'plugin',
            startedAtMs: now,
            settled: false,
          };
          this.registerInFlightRun(run);
          let handlerPromise: Promise<void>;
          try {
            handlerPromise = Promise.resolve(
              this.pluginScheduleHandler({
                pluginId,
                automationId: id,
                agentId,
                ownerUserId,
                name,
                payload,
                isOneShot,
              }),
            );
          } catch (err) {
            handlerPromise = Promise.reject(err);
          }
          void handlerPromise.then(
            () => this.settleInFlightRun(run, { status: 'succeeded' }),
            (err) =>
              this.settleInFlightRun(run, {
                status: 'failed',
                errMsg: err instanceof Error ? err.message : String(err),
              }),
          );
          continue;
        }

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
          const ownerMeta = this.resolveRunOwner(agentId);
          const runContext: AutomationRunContext = {
            runId,
            automationId: id,
            automationName: name,
            trigger: 'cron',
            startedAtMs: now,
            runTimeoutMs: this.runTimeoutMs,
            unattendedPolicy: normalizeUnattendedPolicy(row.unattended_policy),
            extraAllowedTools: (() => {
              try {
                const parsed = typeof row.extra_allowed_tools_json === 'string' && row.extra_allowed_tools_json
                  ? JSON.parse(row.extra_allowed_tools_json)
                  : [];
                return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
              } catch {
                return [];
              }
            })(),
            ...ownerMeta,
          };
          this.registerInFlightRun(run);
          let triggerPromise: Promise<string | void>;
          try {
            triggerPromise = Promise.resolve(this.triggerFn(agentId, prompt, id, runContext));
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
    } finally {
      this.tickInFlight = false;
    }
  }

  listForAgent(agentId: string, opts?: { includePlugin?: boolean }) {
    return listAgentAutomations(this.db, agentId, opts).map((r) => this.mapAutomation(r));
  }

  listAll(ownerUserId?: string, opts?: { includePlugin?: boolean }) {
    return listAllAutomations(this.db, ownerUserId, opts).map((r) => this.mapAutomation(r));
  }

  private resolveRunOwner(agentId: string): { ownerUserId?: string; ownerRole?: 'admin' | 'member' } {
    const agent = this.db.getAgentRecord?.(agentId);
    if (!agent?.ownerUserId) return {};
    const user = this.db.getUserById?.(agent.ownerUserId);
    const ownerRole: 'admin' | 'member' = user?.role === 'admin' ? 'admin' : 'member';
    return { ownerUserId: agent.ownerUserId, ownerRole };
  }

  private ensureInboundWebhookRow(agentId: string, automationId: string, name: string): { id: string; secret: string } {
    return ensureInboundWebhookRow(this.db, agentId, automationId, name);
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
      unattendedPolicy?: AutomationUnattendedPolicy;
      extraAllowedTools?: string[];
      prompt: string;
      enabled?: boolean;
    },
  ) {
    const id = insertAutomation(this.db, agentId, input);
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
      unattendedPolicy?: AutomationUnattendedPolicy;
      extraAllowedTools?: string[];
      prompt?: string;
      enabled?: boolean;
    },
  ) {
    const cur = this.getAutomation(agentId, automationId);
    if (!cur) return null;
    updateAutomation(this.db, agentId, automationId, cur, patch, (name) => {
      this.ensureInboundWebhookRow(agentId, automationId, name);
    });
    this.bus.publish('automations', { agentId, automationId }, { agentId });
    return this.getAutomation(agentId, automationId);
  }

  deleteAutomation(agentId: string, automationId: string): boolean {
    let runningIds: string[] = [];
    try {
      const rows = this.db.db
        .prepare("SELECT id FROM automation_runs WHERE automation_id = ? AND status = 'running'")
        .all(automationId) as Array<{ id: string }>;
      runningIds = rows.map((r) => String(r.id));
    } catch {
      runningIds = [];
    }
    const bucket = this.inFlightRuns.get(automationId);
    if (bucket) {
      for (const runId of bucket.keys()) {
        if (!runningIds.includes(runId)) runningIds.push(runId);
      }
    }
    if (deleteAutomation(this.db, agentId, automationId)) {
      const inFlightBucket = this.inFlightRuns.get(automationId);
      if (inFlightBucket) {
        for (const run of inFlightBucket.values()) {
          run.settled = true;
        }
      }
      this.inFlightRuns.delete(automationId);
      this.latestRunIdByAutomation.delete(automationId);
      this.pendingLatestOutcome.delete(automationId);
      for (const runId of runningIds) {
        this.runTimeoutCleanupFn?.({ runId, automationId, agentId });
      }
      this.bus.publish('automations', { agentId, automationId, deleted: true }, { agentId });
      return true;
    }
    return false;
  }

  getAutomation(agentId: string, automationId: string) {
    const r = findAutomation(this.db, agentId, automationId);
    return r ? this.mapAutomation(r) : null;
  }

  private readWebhookMeta(webhookId: string) {
    return readWebhookMeta(this.db, webhookId);
  }

  getWebhookCredential(agentId: string, automationId: string): AutomationWebhookCredentialResult | null {
    const auto = findWebhookAutomation(this.db, agentId, automationId);
    if (!auto) return null;
    const hook = this.ensureInboundWebhookRow(agentId, automationId, auto.name);
    const meta = this.readWebhookMeta(hook.id);
    return webhookCredential(automationId, hook, meta);
  }

  updateWebhookConfig(
    agentId: string,
    automationId: string,
    patch: WebhookConfigPatch,
  ): AutomationWebhookCredentialResult | null {
    const auto = findWebhookAutomation(this.db, agentId, automationId);
    if (!auto) return null;
    const hook = this.ensureInboundWebhookRow(agentId, automationId, auto.name);
    const current = this.readWebhookMeta(hook.id);
    const ownerId = this.db.getAgentRecord(agentId)?.ownerUserId;
    const allowLocalhost = ownerId ? this.db.getUserById(ownerId)?.role === 'admin' : false;
    return updateWebhookConfig(this.db, automationId, hook, current, patch, { allowLocalhost });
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
      const contextTrigger: AutomationRunContext['trigger'] =
        trig === 'webhook' || trig === 'webhook-test' || Boolean(payloadSummary)
          ? 'webhook'
          : trig === 'cron'
            ? 'cron'
            : trig === 'event'
              ? 'event'
              : 'manual';
      const ownerMeta = this.resolveRunOwner(agentId);
      const runContext: AutomationRunContext = {
        runId,
        automationId,
        automationName: auto.name,
        trigger: contextTrigger,
        startedAtMs: now,
        runTimeoutMs: this.runTimeoutMs,
        unattendedPolicy: normalizeUnattendedPolicy(auto.unattendedPolicy),
        ...(Array.isArray(auto.extraAllowedTools) && auto.extraAllowedTools.length > 0
          ? { extraAllowedTools: auto.extraAllowedTools }
          : {}),
        ...ownerMeta,
      };
      this.registerInFlightRun(run);
      let triggerPromise: Promise<string | void>;
      try {
        triggerPromise = Promise.resolve(this.triggerFn(agentId, effectivePrompt, automationId, runContext));
      } catch (err) {
        triggerPromise = Promise.reject(err);
      }
      // Prevent unhandled rejections if the underlying trigger rejects after a timeout settles the race.
      triggerPromise.catch(() => {});
      let timeoutHandle: NodeJS.Timeout | null = null;
      let timedOut = false;
      const timeoutErr = `run_timeout: Routine run timed out after ${Math.round(this.runTimeoutMs / 1000)}s`;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          reject(new Error(timeoutErr));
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
        const settled = this.settleInFlightRun(run, {
          status: 'failed',
          errMsg: err instanceof Error ? err.message : String(err),
        });
        if (settled && timedOut) {
          this.runTimeoutCleanupFn?.({ runId, automationId, agentId });
        }
        throw err;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    } else if (trig === 'webhook') {
      const ag = this.db.getAgentRecord(agentId);
      if (ag) {
        publishWebhookCompletion(this.db, this.bus, ag, { agentId, automationId, runId, automationName: auto.name });
      }
    }
    return true;
  }

  async deliverOutboundWebhook(
    webhookId: string,
    eventName: string,
    payload: unknown,
    opts?: { allowLocalhost?: boolean; lookupFn?: DnsLookupFn; fetchImpl?: FetchLike },
  ): Promise<{ delivered: boolean; status?: number }> {
    const send = prepareOutboundWebhook(this.db, webhookId, eventName, payload, opts);
    if (!send) return { delivered: false };
    try {
      const res = await send();
      await readBoundedResponseText(res, MAX_WEBHOOK_RESPONSE_BYTES).catch(() => ({
        text: '',
        truncated: false,
      }));
      recordWebhookDelivery(this.db, webhookId, res.status);
      return { delivered: res.ok, status: res.status };
    } catch {
      recordWebhookDelivery(this.db, webhookId, 0);
      return { delivered: false, status: 0 };
    }
  }

  private mapAutomation(r: Record<string, unknown>): AutomationSummaryRecord {
    return mapAutomation(r);
  }
}
