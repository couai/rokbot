import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateAndUpdateAlerts,
  listDiagnosticAlerts,
  runDiagnosticAlertSweep,
} from '../src/kernel/diagnostics/alerts.js';
import { DiagnosticScheduler } from '../src/kernel/diagnostics/scheduler.js';
import { recordTurnDiagnostic } from '../src/kernel/diagnostics/turn-telemetry.js';
import { HostDatabase } from '../src/storage/db.js';
import { upsertDiagnosticGrant } from '../src/kernel/diagnostics/grants.js';
import {
  classifyDiagnosticError,
  getPluginAndConnectorHealth,
  recordDiagnosticSourceOutcome,
} from '../src/kernel/diagnostics/health-errors.js';
import {
  buildProductionBenchTrends,
  buildWaterfallTimeline,
  compareProductionBenchRuns,
  listProductionBenchRuns,
  runIsolatedProductionBench,
  saveProductionBenchRuns,
} from '../src/kernel/diagnostics/production-bench.js';
import {
  generatePeriodicDiagnosticReport,
  generateVersionPerformanceReport,
  listDiagnosticReports,
} from '../src/kernel/diagnostics/reports.js';
import { ADMIN_UI_OPS_DIAGNOSTICS_JS } from '../src/server/admin-ui/ops/diagnostics.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { handleAdminDiagnosticsGrantsRoutes } from '../src/server/routes/admin/diagnostics-grants.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function bootTestHost() {
  const dir = makeTempDir('rokbot-diag-s34-');
  const server: HostServer = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'none',
  });
  await server.start(false);
  cleanups.push(() => server.stop());

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });

  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
  });
  expect(loginRes.status).toBe(200);
  const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

  return { server, admin, adminCookie };
}

describe('diagnostics stage 3 & 4: bench:production comparison/trends/waterfall, plugin health, error stratification, alerts & non-outbound reports', () => {
  it('runs isolated bench:production across scenarios/contexts/models/versions, aligns comparisons by scenario+context, and builds waterfall/trends', () => {
    const baseRuns = runIsolatedProductionBench({
      scenarios: ['chat_cold_start', 'chat_warm_followup', 'compaction_recovery'],
      contexts: ['short', 'long'],
      models: [{ model: 'model-v1', baseLatencyMs: 60, supportsCache: true }],
      hostVersion: '0.3.14',
      runsPerCell: 2,
      nowMs: 1_700_000_000_000,
    });
    const headRuns = runIsolatedProductionBench({
      scenarios: ['chat_cold_start', 'chat_warm_followup', 'compaction_recovery'],
      contexts: ['short', 'long'],
      models: [{ model: 'model-v2', baseLatencyMs: 140, supportsCache: true }],
      hostVersion: '0.3.15',
      runsPerCell: 2,
      nowMs: 1_700_000_100_000,
    });

    expect(baseRuns.length).toBe(6);
    expect(headRuns.length).toBe(6);

    // Missing firstVisibleP50Ms on compaction_recovery stays null (never coerced to 0)
    const compBase = baseRuns.find((r) => r.scenarioId === 'compaction_recovery');
    expect(compBase?.firstVisibleP50Ms).toBeNull();
    expect(compBase?.cacheHitRate).toBeNull();

    const comparisons = compareProductionBenchRuns(baseRuns, headRuns);
    expect(comparisons.length).toBe(6);
    const warmShort = comparisons.find(
      (c) => c.scenarioId === 'chat_warm_followup' && c.contextTier === 'short',
    )!;
    expect(warmShort.deltas.ttftP50DeltaMs).toBeGreaterThan(0);
    expect(warmShort.regression).toBe(true);

    const wf = buildWaterfallTimeline({
      promptAssemblyMs: 5,
      firstEventMs: 45,
      reasoningMs: 20,
      generationMs: 90,
      toolExecutionMs: 30,
      totalDurationMs: 185,
    });
    expect(wf.map((s) => s.stage)).toEqual([
      'prompt_assembly',
      'wait_first_event',
      'reasoning',
      'visible_generation',
      'tool_execution',
    ]);

    const trends = buildProductionBenchTrends([...baseRuns, ...headRuns]);
    expect(trends.length).toBe(12);
    expect(trends[0]!.hostVersion).toBe('0.3.14');
    expect(trends[trends.length - 1]!.hostVersion).toBe('0.3.15');
  });

  it('stratifies errors, tracks plugin/connector health, enforces alert sample/cooldown/merge/recovery, and defaults reports to no-outbound', async () => {
    const { server, admin, adminCookie } = await bootTestHost();
    const now = 1_700_000_000_000;

    // Error stratification with secret redaction
    const authErr = classifyDiagnosticError('401 Unauthorized: Bearer sk-secret-token-999', {
      source: 'connector',
      statusCode: 401,
    });
    expect(authErr.layer).toBe('auth');
    expect(authErr.severity).toBe('critical');
    expect(authErr.sanitizedSummary).not.toContain('sk-secret-token-999');

    const rateErr = classifyDiagnosticError('429 Too Many Requests', { source: 'llm', statusCode: 429 });
    expect(rateErr.layer).toBe('rate_limit');
    expect(rateErr.retryable).toBe(true);

    // Record outcomes for a plugin
    for (let i = 0; i < 4; i++) {
      recordDiagnosticSourceOutcome(server.db, {
        source: 'plugin',
        sourceId: 'markdown-exporter',
        ok: false,
        latencyMs: 120,
        agentId: 'main',
        userId: admin.id,
        error: new Error('Request timed out after 5000ms'),
        nowMs: now + i * 100,
      });
    }
    recordDiagnosticSourceOutcome(server.db, {
      source: 'plugin',
      sourceId: 'markdown-exporter',
      ok: true,
      latencyMs: 25,
      agentId: 'main',
      userId: admin.id,
      nowMs: now + 500,
    });

    const health = getPluginAndConnectorHealth(server.db, { role: 'admin' });
    const pluginItem = health.items.find((i) => i.id === 'markdown-exporter');
    expect(pluginItem).toBeDefined();
    expect(pluginItem!.totalCalls).toBe(5);
    expect(pluginItem!.errorCalls).toBe(4);
    expect(pluginItem!.timeoutCalls).toBe(4);
    expect(health.errorStratification.byLayer.timeout).toBe(4);

    // Alert gating: low sample count suppressed
    const lowSamples = evaluateAndUpdateAlerts(server.db, {
      dedupKey: 'error_spike:main:chat',
      kind: 'error_spike',
      severity: 'critical',
      agentId: 'main',
      userId: admin.id,
      scenario: 'chat',
      sampleCount: 2,
      minSamples: 5,
      metricValue: 1.0,
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.1,
      cooldownMs: 60_000,
      summary: 'Too few samples',
      nowMs: now,
    });
    expect(lowSamples.action).toBe('suppressed_low_samples');

    // Breach with sufficient samples -> fires
    const fired = evaluateAndUpdateAlerts(server.db, {
      dedupKey: 'error_spike:main:chat',
      kind: 'error_spike',
      severity: 'critical',
      agentId: 'main',
      userId: admin.id,
      scenario: 'chat',
      sampleCount: 10,
      minSamples: 5,
      metricValue: 0.5,
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.1,
      cooldownMs: 60_000,
      summary: '50% error spike',
      nowMs: now + 1_000,
    });
    expect(fired.action).toBe('fired');

    // Repeat breach within cooldown -> merges into single alert (occurrenceCount = 2)
    const merged = evaluateAndUpdateAlerts(server.db, {
      dedupKey: 'error_spike:main:chat',
      kind: 'error_spike',
      severity: 'critical',
      agentId: 'main',
      userId: admin.id,
      scenario: 'chat',
      sampleCount: 12,
      minSamples: 5,
      metricValue: 0.55,
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.1,
      cooldownMs: 60_000,
      summary: '55% error spike',
      nowMs: now + 10_000,
    });
    expect(merged.action).toBe('merged_in_cooldown');
    if ('alert' in merged) {
      expect(merged.alert.occurrenceCount).toBe(2);
    }

    // Recovery -> resolves alert
    const recovered = evaluateAndUpdateAlerts(server.db, {
      dedupKey: 'error_spike:main:chat',
      kind: 'error_spike',
      severity: 'critical',
      agentId: 'main',
      userId: admin.id,
      scenario: 'chat',
      sampleCount: 15,
      minSamples: 5,
      metricValue: 0.02,
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.1,
      cooldownMs: 60_000,
      summary: 'Recovered',
      nowMs: now + 20_000,
    });
    expect(recovered.action).toBe('resolved');
    if ('alert' in recovered) {
      expect(recovered.alert.status).toBe('resolved');
      expect(recovered.alert.recoveryReason).toContain('recovered');
    }

    // Re-trigger within cooldown after recovery -> suppressed
    const suppressedCooldown = evaluateAndUpdateAlerts(server.db, {
      dedupKey: 'error_spike:main:chat',
      kind: 'error_spike',
      severity: 'critical',
      agentId: 'main',
      userId: admin.id,
      scenario: 'chat',
      sampleCount: 10,
      minSamples: 5,
      metricValue: 0.4,
      thresholdValue: 0.25,
      recoveryThresholdValue: 0.1,
      cooldownMs: 60_000,
      summary: 'Cooldown check',
      nowMs: now + 25_000,
    });
    expect(suppressedCooldown.action).toBe('suppressed_cooldown');

    // Run alert sweep + save bench runs + generate periodic & version reports (default NO outbound!)
    runDiagnosticAlertSweep(server.db, { agentId: 'main', userId: admin.id, nowMs: now + 30_000 });
    const baseBench = runIsolatedProductionBench({
      scenarios: ['chat_cold_start'],
      contexts: ['short'],
      models: [{ model: 'm-base', baseLatencyMs: 60 }],
      hostVersion: '0.3.14',
      runsPerCell: 1,
      nowMs: now,
    });
    const headBench = runIsolatedProductionBench({
      scenarios: ['chat_cold_start'],
      contexts: ['short'],
      models: [{ model: 'm-head', baseLatencyMs: 90 }],
      hostVersion: '0.3.15',
      runsPerCell: 1,
      nowMs: now + 1000,
    });
    saveProductionBenchRuns(server.db, [...baseBench, ...headBench]);
    expect(listProductionBenchRuns(server.db, { limit: 10 }).length).toBe(2);

    const dailyReport = generatePeriodicDiagnosticReport(server.db, {
      reportType: 'periodic_daily',
      hostVersion: '0.3.15',
      agentId: 'main',
      userId: admin.id,
      nowMs: now + 40_000,
    });
    expect(dailyReport.outboundPolicy).toBe('disabled_by_default');
    expect(dailyReport.outboundDispatched).toBe(false);

    const verReport = generateVersionPerformanceReport(server.db, {
      hostVersion: '0.3.15',
      baselineVersion: '0.3.14',
      nowMs: now + 41_000,
    });
    expect(verReport.outboundPolicy).toBe('disabled_by_default');
    expect(verReport.outboundDispatched).toBe(false);
    expect((verReport.summary as { comparedCells: number }).comparedCells).toBe(1);
    expect(listDiagnosticReports(server.db, { limit: 10 }).length).toBe(2);
    expect(listDiagnosticAlerts(server.db, { limit: 10 }).length).toBeGreaterThanOrEqual(1);

    // DiagnoseSystemHealth tool honors full_readonly grant and exposes health/alerts/reports
    upsertDiagnosticGrant(server.db, {
      agentId: 'main',
      grantedByUserId: admin.id,
      preset: 'full_readonly',
      expiresInSec: 3600,
    });
    const toolRes = await server.kernel.tools.execute(
      'main',
      admin.id,
      'DiagnoseSystemHealth',
      { range: '7d' },
      { scenario: 'chat' },
    );
    expect(toolRes.isError).toBeUndefined();
    const toolOut = toolRes.output as Record<string, unknown>;
    expect(Array.isArray(toolOut.plugins)).toBe(true);
    expect(Array.isArray(toolOut.alerts)).toBe(true);
    expect(Array.isArray(toolOut.reports)).toBe(true);

    // Admin HTTP endpoints work cleanly
    const benchRes = await fetch(`${server.url}/admin/api/diagnostics/bench`, {
      headers: { Cookie: adminCookie },
    });
    expect(benchRes.status).toBe(200);
    const repRes = await fetch(`${server.url}/admin/api/diagnostics/reports`, {
      headers: { Cookie: adminCookie },
    });
    expect(repRes.status).toBe(200);

    // Admin scheduler config / status / tick routes work cleanly and parse-check Admin UI JS
    const schedGet = await fetch(`${server.url}/admin/api/diagnostics/scheduler`, {
      headers: { Cookie: adminCookie },
    });
    expect(schedGet.status).toBe(200);
    const schedBody = (await schedGet.json()) as {
      ok: boolean;
      available: boolean;
      config: { enabled: boolean; outboundEnabled: boolean };
    };
    expect(schedBody.ok).toBe(true);
    expect(schedBody.available).toBe(true);
    expect(schedBody.config.outboundEnabled).toBe(false);

    const schedPut = await fetch(`${server.url}/admin/api/diagnostics/scheduler`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ minRunIntervalMs: 120_000, versionMinSamplesPerVersion: 4 }),
    });
    expect(schedPut.status).toBe(200);
    const schedPutBody = (await schedPut.json()) as {
      config: { minRunIntervalMs: number; versionMinSamplesPerVersion: number; outboundEnabled: boolean };
    };
    expect(schedPutBody.config.minRunIntervalMs).toBe(120_000);
    expect(schedPutBody.config.versionMinSamplesPerVersion).toBe(4);
    expect(schedPutBody.config.outboundEnabled).toBe(false);

    const schedTick = await fetch(`${server.url}/admin/api/diagnostics/scheduler/tick`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    expect(schedTick.status).toBe(200);

    const adminHtmlRes = await fetch(`${server.url}/admin`, { headers: { Cookie: adminCookie } });
    expect(adminHtmlRes.status).toBe(200);
    const adminHtml = await adminHtmlRes.text();
    expect(adminHtml).toContain('runSchedulerTickBtn');
    const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = scriptRe.exec(adminHtml)) !== null) {
      expect(() => new vm.Script(sm![1] ?? '')).not.toThrow();
    }
  });

  it('runs background scheduler with fake timers (no Admin UI needed), enforces rate limits, deduplicates restarts, cleans expired reports, and stops cleanly', async () => {
    const dir = makeTempDir('rokbot-diag-sched-fake-');
    const server: HostServer = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'none',
    });
    // Start full lifecycle (startScheduler=true) WITHOUT ever opening Admin UI
    await server.start(true);
    cleanups.push(() => server.stop());

    expect(server.kernel.diagnosticScheduler.isRunning()).toBe(true);
    expect(server.kernel.diagnosticScheduler.getConfig().outboundEnabled).toBe(false);

    // Seed expired historical report & resolved alert that must be pruned during scheduler cleanup
    const oldMs = new Date('2027-01-01T10:00:00.000Z').getTime() - 120 * 86_400_000;
    server.db.db
      .prepare(
        `INSERT INTO diagnostic_reports (
          id, report_type, period_key, host_version, baseline_version,
          agent_id, user_id, scenario, summary_json, report_md,
          outbound_policy, outbound_dispatched, created_at_ms
        ) VALUES ('rep-expired', 'periodic_daily', '2026-01-01', '0.1.0-native', NULL, NULL, NULL, NULL, '{}', '# Old', 'disabled_by_default', 0, ?)`,
      )
      .run(oldMs);
    server.db.db
      .prepare(
        `INSERT INTO diagnostic_alerts (
          id, dedup_key, kind, status, severity, agent_id, user_id, scenario,
          sample_count, occurrence_count, cooldown_until_ms, summary,
          first_triggered_at_ms, last_observed_at_ms, resolved_at_ms
        ) VALUES ('alert-expired', 'old-key', 'error_spike', 'resolved', 'warning', NULL, NULL, NULL, 10, 1, 0, 'Old resolved', ?, ?, ?)`,
      )
      .run(oldMs, oldMs, oldMs);

    vi.useFakeTimers();
    const t0 = new Date('2027-01-02T09:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    // Configure short tick interval & rate limit via updateConfig (does not require Admin UI interaction)
    server.kernel.diagnosticScheduler.updateConfig(
      {
        enabled: true,
        tickIntervalMs: 1_000,
        minRunIntervalMs: 500,
        alertSweepMinIntervalMs: 500,
        reportRetentionDays: 30,
        periodicDailyEnabled: true,
        periodicWeeklyEnabled: true,
      },
      t0,
    );

    // Advance fake clock 1s -> timer fires automatically
    await vi.advanceTimersByTimeAsync(1_000);
    const reportsAfterTick1 = listDiagnosticReports(server.db, { limit: 20 });
    expect(reportsAfterTick1.some((r) => r.reportType === 'periodic_daily' && r.periodKey === '2027-01-02')).toBe(true);
    expect(reportsAfterTick1.some((r) => r.reportType === 'periodic_weekly' && r.periodKey === '2026-W53')).toBe(true);
    for (const r of reportsAfterTick1) {
      expect(r.outboundDispatched).toBe(false);
      expect(r.outboundPolicy).toBe('disabled_by_default');
    }
    // Expired report & resolved alert should be purged
    expect(server.db.db.prepare("SELECT 1 FROM diagnostic_reports WHERE id = 'rep-expired'").get()).toBeUndefined();
    expect(server.db.db.prepare("SELECT 1 FROM diagnostic_alerts WHERE id = 'alert-expired'").get()).toBeUndefined();

    // Rate limiting: manual/timer call within minRunIntervalMs skips
    const rateLimited = server.kernel.diagnosticScheduler.tick(t0 + 1_200);
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.skippedReason).toBe('rate_limited');

    // Next timer tick on SAME day/week does NOT duplicate daily/weekly reports
    await vi.advanceTimersByTimeAsync(1_000);
    const reportsAfterTick2 = listDiagnosticReports(server.db, { limit: 20 });
    expect(reportsAfterTick2.filter((r) => r.reportType === 'periodic_daily').length).toBe(1);
    expect(reportsAfterTick2.filter((r) => r.reportType === 'periodic_weekly').length).toBe(1);

    // Simulate Host restart against SAME SQLite DB -> must deduplicate same-day/week reports cleanly
    server.kernel.diagnosticScheduler.stop();
    const restarted = new DiagnosticScheduler(server.db, {
      hostVersion: server.kernel.hostVersion,
    });
    const afterRestartTick = restarted.tick(t0 + 5_000, { force: true });
    expect(afterRestartTick.ok).toBe(true);
    expect(afterRestartTick.dailyReportId).toBeNull();
    expect(afterRestartTick.weeklyReportId).toBeNull();
    expect(listDiagnosticReports(server.db, { limit: 20 }).length).toBe(2);

    // Advance clock to next day -> generates ONLY the new day's daily report, keeps same ISO week deduplicated
    const nextDayMs = new Date('2027-01-03T09:00:00.000Z').getTime();
    const nextDayTick = restarted.tick(nextDayMs, { force: true });
    expect(nextDayTick.dailyReportId).toBeTruthy();
    expect(nextDayTick.weeklyReportId).toBeNull();

    // Clean stop guard: after stop(), advancing fake timers or ticking performs zero DB writes
    restarted.stop();
    const stoppedTick = restarted.tick(nextDayMs + 10_000, { force: true });
    expect(stoppedTick.ok).toBe(false);
    expect(stoppedTick.skippedReason).toBe('stopped');
  });

  it('auto-triggers version performance report only on real upgrade with sufficient samples, surviving restarts without duplicate reports', async () => {
    const dir = makeTempDir('rokbot-diag-ver-upgrade-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const baseNow = new Date('2027-01-02T12:00:00.000Z').getTime();
    // Insert a legacy row with NULL host_version -> must NEVER trigger a fake upgrade
    recordTurnDiagnostic(db, {
      turnId: 'leg-0',
      requestId: 'leg-req-0',
      agentId: 'main',
      botId: 'main',
      userId: 'u-1',
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'p1',
      profileId: 'prof1',
      model: 'gpt-upgrade-test',
      apiFormat: 'openai',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 5,
      firstEventMs: 40,
      firstEventKind: 'text',
      firstVisibleTextMs: 45,
      ttftMs: 45,
      reasoningMs: null,
      generationMs: 90,
      toolExecutionMs: null,
      totalDurationMs: 135,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 100,
      outputTokens: 30,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheReported: false,
      cacheHitRate: null,
      prefixStatus: 'cold-start',
      blockFingerprints: {},
      changedBlocks: [],
      attributionFacts: {},
      attributionHypotheses: [],
      hostVersion: null,
      createdAtMs: baseNow - 10_000,
    });

    // Boot v1 (0.2.0-native) with 4 real turn samples on v1
    for (let i = 0; i < 4; i++) {
      recordTurnDiagnostic(db, {
        turnId: `v1-turn-${i}`,
        requestId: `v1-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-1',
        scenario: 'chat',
        stepIndex: 0,
        providerId: 'p1',
        profileId: 'prof1',
        model: 'gpt-upgrade-test',
        apiFormat: 'openai',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 8,
        firstEventMs: 60 + i,
        firstEventKind: 'text',
        firstVisibleTextMs: 65 + i,
        ttftMs: 65 + i,
        reasoningMs: null,
        generationMs: 100,
        toolExecutionMs: null,
        totalDurationMs: 165,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 200,
        outputTokens: 40,
        reasoningTokens: null,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReported: true,
        cacheHitRate: 0.4,
        prefixStatus: 'warm-append',
        blockFingerprints: {},
        changedBlocks: [],
        attributionFacts: {},
        attributionHypotheses: [],
        hostVersion: '0.2.0-native',
        createdAtMs: baseNow - 5_000 + i,
      });
    }

    const schedV1 = new DiagnosticScheduler(db, {
      hostVersion: '0.2.0-native',
      config: {
        minRunIntervalMs: 0,
        versionMinSamplesPerVersion: 3,
        versionReportCooldownMs: 60_000,
      },
    });
    const tickV1 = schedV1.tick(baseNow);
    expect(tickV1.versionReportStatus).toBe('no_upgrade');
    expect(listDiagnosticReports(db, { reportType: 'version_comparison' }).length).toBe(0);

    // Upgrade to v2 (0.2.1-native) with only 1 sample initially -> must wait for sufficient samples
    recordTurnDiagnostic(db, {
      turnId: 'v2-turn-0',
      requestId: 'v2-req-0',
      agentId: 'main',
      botId: 'main',
      userId: 'u-1',
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'p1',
      profileId: 'prof1',
      model: 'gpt-upgrade-test',
      apiFormat: 'openai',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 8,
      firstEventMs: 120,
      firstEventKind: 'text',
      firstVisibleTextMs: 130,
      ttftMs: 130,
      reasoningMs: null,
      generationMs: 140,
      toolExecutionMs: null,
      totalDurationMs: 270,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 210,
      outputTokens: 45,
      reasoningTokens: null,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReported: true,
      cacheHitRate: 0.25,
      prefixStatus: 'warm-append',
      blockFingerprints: {},
      changedBlocks: [],
      attributionFacts: {},
      attributionHypotheses: [],
      hostVersion: '0.2.1-native',
      createdAtMs: baseNow + 1_000,
    });

    const schedV2First = new DiagnosticScheduler(db, {
      hostVersion: '0.2.1-native',
      config: {
        minRunIntervalMs: 0,
        versionMinSamplesPerVersion: 3,
        versionReportCooldownMs: 60_000,
      },
    });
    const waitTick = schedV2First.tick(baseNow + 2_000);
    expect(waitTick.previousHostVersion).toBe('0.2.0-native');
    expect(waitTick.versionReportStatus).toBe('waiting_for_samples');
    expect(listDiagnosticReports(db, { reportType: 'version_comparison' }).length).toBe(0);

    // Simulate restart on v2 BEFORE threshold reached -> pending previousHostVersion recovers, adds remaining 2 samples -> generates report
    const schedV2Restarted = new DiagnosticScheduler(db, {
      hostVersion: '0.2.1-native',
      config: {
        minRunIntervalMs: 0,
        versionMinSamplesPerVersion: 3,
        versionReportCooldownMs: 60_000,
      },
    });
    for (let i = 1; i <= 2; i++) {
      recordTurnDiagnostic(db, {
        turnId: `v2-turn-${i}`,
        requestId: `v2-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-1',
        scenario: 'chat',
        stepIndex: 0,
        providerId: 'p1',
        profileId: 'prof1',
        model: 'gpt-upgrade-test',
        apiFormat: 'openai',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 8,
        firstEventMs: 125 + i,
        firstEventKind: 'text',
        firstVisibleTextMs: 135 + i,
        ttftMs: 135 + i,
        reasoningMs: null,
        generationMs: 140,
        toolExecutionMs: null,
        totalDurationMs: 275,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 210,
        outputTokens: 45,
        reasoningTokens: null,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReported: true,
        cacheHitRate: 0.25,
        prefixStatus: 'warm-append',
        blockFingerprints: {},
        changedBlocks: [],
        attributionFacts: {},
        attributionHypotheses: [],
        hostVersion: '0.2.1-native',
        createdAtMs: baseNow + 3_000 + i,
      });
    }

    const genTick = schedV2Restarted.tick(baseNow + 4_000);
    expect(genTick.versionReportStatus).toBe('generated');
    expect(genTick.versionReportId).toBeTruthy();

    const verReports = listDiagnosticReports(db, { reportType: 'version_comparison' });
    expect(verReports.length).toBe(1);
    const vr = verReports[0]!;
    expect(vr.periodKey).toBe('0.2.0-native->0.2.1-native');
    expect(vr.baselineVersion).toBe('0.2.0-native');
    expect(vr.hostVersion).toBe('0.2.1-native');
    expect(vr.outboundDispatched).toBe(false);
    expect((vr.summary as { turnComparedCells: number }).turnComparedCells).toBe(1);
    expect((vr.summary as { regressionsCount: number }).regressionsCount).toBe(1);

    // Further restarts or ticks on v2 remain idempotent (never duplicate)
    const schedV2Third = new DiagnosticScheduler(db, {
      hostVersion: '0.2.1-native',
      config: { minRunIntervalMs: 0, versionMinSamplesPerVersion: 3 },
    });
    const dupTick = schedV2Third.tick(baseNow + 100_000);
    expect(dupTick.versionReportStatus).toBe('already_generated');
    expect(dupTick.versionReportId).toBeNull();
    expect(listDiagnosticReports(db, { reportType: 'version_comparison' }).length).toBe(1);

    // Consecutive upgrade to v3 within versionReportCooldownMs must respect cooldown, then fire once cooldown elapses
    for (let i = 0; i < 3; i++) {
      recordTurnDiagnostic(db, {
        turnId: `v3-turn-${i}`,
        requestId: `v3-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-1',
        scenario: 'chat',
        stepIndex: 0,
        providerId: 'p1',
        profileId: 'prof1',
        model: 'gpt-upgrade-test',
        apiFormat: 'openai',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 8,
        firstEventMs: 90,
        firstEventKind: 'text',
        firstVisibleTextMs: 95,
        ttftMs: 95,
        reasoningMs: null,
        generationMs: 110,
        toolExecutionMs: null,
        totalDurationMs: 205,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 210,
        outputTokens: 45,
        reasoningTokens: null,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        cacheReported: true,
        cacheHitRate: 0.48,
        prefixStatus: 'warm-append',
        blockFingerprints: {},
        changedBlocks: [],
        attributionFacts: {},
        attributionHypotheses: [],
        hostVersion: '0.2.2-native',
        createdAtMs: baseNow + 10_000 + i,
      });
    }
    const schedV3Cooldown = new DiagnosticScheduler(db, {
      hostVersion: '0.2.2-native',
      config: { minRunIntervalMs: 0, versionMinSamplesPerVersion: 3, versionReportCooldownMs: 60_000 },
    });
    const cooldownTick = schedV3Cooldown.tick(baseNow + 20_000);
    expect(cooldownTick.previousHostVersion).toBe('0.2.1-native');
    expect(cooldownTick.versionReportStatus).toBe('cooldown');

    const postCooldownTick = schedV3Cooldown.tick(baseNow + 70_000);
    expect(postCooldownTick.versionReportStatus).toBe('generated');
    expect(listDiagnosticReports(db, { reportType: 'version_comparison' }).length).toBe(2);
  });

  it('prevents false cache_drop alerts on write-only samples and uses weighted read hit rate in alerts & reports', () => {
    const dir = makeTempDir('rokbot-diag-cache-rw-alerts-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const now = new Date('2027-01-02T15:00:00.000Z').getTime();

    // 6 write-only steps (cacheRead unreported, cacheWrite=1500) must NEVER fire cache_drop!
    for (let i = 0; i < 6; i++) {
      recordTurnDiagnostic(db, {
        turnId: `wo-${i}`,
        requestId: `wo-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-cache',
        scenario: 'chat',
        stepIndex: 0,
        providerId: 'p1',
        profileId: 'pr1',
        model: 'm-cache',
        apiFormat: 'anthropic',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 5,
        firstEventMs: 40,
        firstEventKind: 'text',
        firstVisibleTextMs: 45,
        ttftMs: 45,
        reasoningMs: null,
        generationMs: 80,
        toolExecutionMs: null,
        totalDurationMs: 125,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 2000,
        outputTokens: 30,
        reasoningTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: 1500,
        cacheReported: false,
        cacheReadReported: false,
        cacheWriteReported: true,
        cacheHitRate: null,
        prefixStatus: 'warm-append',
        blockFingerprints: {},
        changedBlocks: [],
        attributionFacts: {},
        attributionHypotheses: [],
        hostVersion: '0.2.0-native',
        createdAtMs: now - 10_000 + i,
      });
    }

    const writeOnlySweep = runDiagnosticAlertSweep(db, {
      agentId: 'main',
      userId: 'u-cache',
      scenario: 'chat',
      minSamples: 5,
      nowMs: now,
    });
    expect(writeOnlySweep.some((o) => 'alert' in o && o.alert.kind === 'cache_drop')).toBe(false);
    expect(listDiagnosticAlerts(db, { agentId: 'main', userId: 'u-cache' }).length).toBe(0);

    // Periodic report reflects readCoverage=0, writeCoverage=1, weighted cacheAvgHitRate=null (not 0)
    const writeOnlyReport = generatePeriodicDiagnosticReport(db, {
      reportType: 'periodic_daily',
      hostVersion: '0.2.0-native',
      agentId: 'main',
      userId: 'u-cache',
      scenario: 'chat',
      nowMs: now,
    });
    const woTel = writeOnlyReport.summary.turnTelemetry as Record<string, unknown>;
    expect(woTel.cacheReadReportedCount).toBe(0);
    expect(woTel.cacheWriteReportedCount).toBe(6);
    expect(woTel.cacheTotalWriteTokens).toBe(9000);
    expect(woTel.cacheAvgHitRate).toBeNull();

    // Now add 5 genuinely read-reported low-hit samples (input=1000, read=50 -> 5%) -> fires cache_drop!
    for (let i = 0; i < 5; i++) {
      recordTurnDiagnostic(db, {
        turnId: `low-r-${i}`,
        requestId: `low-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-cache',
        scenario: 'chat',
        stepIndex: 0,
        providerId: 'p1',
        profileId: 'pr1',
        model: 'm-cache',
        apiFormat: 'anthropic',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 5,
        firstEventMs: 40,
        firstEventKind: 'text',
        firstVisibleTextMs: 45,
        ttftMs: 45,
        reasoningMs: null,
        generationMs: 80,
        toolExecutionMs: null,
        totalDurationMs: 125,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 1000,
        outputTokens: 30,
        reasoningTokens: null,
        cacheReadTokens: 50,
        cacheWriteTokens: 0,
        cacheReported: true,
        cacheReadReported: true,
        cacheWriteReported: true,
        cacheHitRate: 0.05,
        prefixStatus: 'warm-append',
        blockFingerprints: {},
        changedBlocks: [],
        attributionFacts: {},
        attributionHypotheses: [],
        hostVersion: '0.2.0-native',
        createdAtMs: now + 100 + i,
      });
    }
    const lowHitSweep = runDiagnosticAlertSweep(db, {
      agentId: 'main',
      userId: 'u-cache',
      scenario: 'chat',
      minSamples: 5,
      nowMs: now + 500,
    });
    const cacheDropFired = lowHitSweep.find((o) => 'alert' in o && o.alert.kind === 'cache_drop');
    expect(cacheDropFired).toBeDefined();
    expect(cacheDropFired && 'alert' in cacheDropFired ? cacheDropFired.alert.status : null).toBe('firing');

    // Recovery via larger high-hit read samples: 5 x (input=5000, read=4500) -> weighted rate becomes (250+22500)/(5000+25000) = 0.758 >= 0.45 -> resolved!
    for (let i = 0; i < 5; i++) {
      recordTurnDiagnostic(db, {
        turnId: `hi-r-${i}`,
        requestId: `hi-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-cache',
        scenario: 'chat',
        stepIndex: 0,
        providerId: 'p1',
        profileId: 'pr1',
        model: 'm-cache',
        apiFormat: 'anthropic',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 5,
        firstEventMs: 40,
        firstEventKind: 'text',
        firstVisibleTextMs: 45,
        ttftMs: 45,
        reasoningMs: null,
        generationMs: 80,
        toolExecutionMs: null,
        totalDurationMs: 125,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 5000,
        outputTokens: 30,
        reasoningTokens: null,
        cacheReadTokens: 4500,
        cacheWriteTokens: 0,
        cacheReported: true,
        cacheReadReported: true,
        cacheWriteReported: true,
        cacheHitRate: 0.9,
        prefixStatus: 'warm-append',
        blockFingerprints: {},
        changedBlocks: [],
        attributionFacts: {},
        attributionHypotheses: [],
        hostVersion: '0.2.0-native',
        createdAtMs: now + 1000 + i,
      });
    }
    const recoverySweep = runDiagnosticAlertSweep(db, {
      agentId: 'main',
      userId: 'u-cache',
      scenario: 'chat',
      minSamples: 5,
      nowMs: now + 2000,
    });
    const cacheDropResolved = recoverySweep.find((o) => 'alert' in o && o.alert.kind === 'cache_drop');
    expect(cacheDropResolved && 'alert' in cacheDropResolved ? cacheDropResolved.alert.status : null).toBe('resolved');
  });

  it('exercises Admin UI scheduler config save, roundtrip reload, validation errors, and member permission checks end-to-end', async () => {
    const { server, adminCookie } = await bootTestHost();
    server.kernel.diagnosticScheduler.start();

    // Non-admin member cannot log into Admin console or access/update/tick scheduler config (401/403)
    const memberUser = server.auth.createUser({
      username: 'member1',
      displayName: 'Member1',
      password: 'member-password-123',
      role: 'member',
    });
    const memberToken = server.auth.pair(
      {
        deviceName: 'MemDev',
        platform: 'desktop',
        clientDeviceId: 'mem-sched-dev',
        username: 'member1',
        password: 'member-password-123',
      },
      server.url,
    ).token;
    const memberLogin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'member1', password: 'member-password-123' }),
    });
    expect([401, 403]).toContain(memberLogin.status);

    const memGet = await fetch(`${server.url}/admin/api/diagnostics/scheduler`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect([401, 403]).toContain(memGet.status);
    const memPut = await fetch(`${server.url}/admin/api/diagnostics/scheduler`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tickIntervalMs: 12000 }),
    });
    expect([401, 403]).toContain(memPut.status);

    // Direct handler defense-in-depth check throws 403 forbidden for member role
    await expect(
      handleAdminDiagnosticsGrantsRoutes({
        req: {} as never,
        res: {} as never,
        url: new URL('http://127.0.0.1/admin/api/diagnostics/scheduler'),
        method: 'PUT',
        sub: '/diagnostics/scheduler',
        auth: { user: memberUser } as never,
        deps: { db: server.db, auth: server.auth, kernel: server.kernel } as never,
      }),
    ).rejects.toMatchObject({ status: 403, message: 'admin role required' });

    // Invalid config payload returns 400 with clear error message
    const badOutbound = await fetch(`${server.url}/admin/api/diagnostics/scheduler`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ outboundEnabled: true }),
    });
    expect(badOutbound.status).toBe(400);
    const badTick = await fetch(`${server.url}/admin/api/diagnostics/scheduler`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tickIntervalMs: 10 }),
    });
    expect(badTick.status).toBe(400);

    // Exercise real Admin UI Ops Diagnostics module (loadDiagnostics -> renderDiagnosticsPage -> bindDiagnosticsEvents -> click Save)
    const els: Record<string, { value: string; checked: boolean; onclick: (() => Promise<void> | void) | null; oninput: (() => void) | null }> = {};
    const extractAttr = (tag: string, attr: string) => {
      const m = new RegExp(`${attr}=(?:"([^"]*)"|'([^']*)')`).exec(tag);
      return m ? (m[1] ?? m[2] ?? '') : '';
    };
    const syncElsFromHtml = (html: string) => {
      for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
        const tag = m[0]!;
        const id = extractAttr(tag, 'id');
        if (!id) continue;
        els[id] = {
          value: extractAttr(tag, 'value'),
          checked: /\bchecked\b/i.test(tag),
          onclick: null,
          oninput: null,
        };
      }
      for (const m of html.matchAll(/<button\b[^>]*id=["']([^"']+)["'][^>]*>/gi)) {
        const id = m[1]!;
        els[id] = els[id] ?? { value: '', checked: false, onclick: null, oninput: null };
      }
    };

    const toasts: Array<{ msg: string; kind: string }> = [];
    let renderedHtml = '';
    const stateObj: Record<string, unknown> = { diagSubTab: 'health' };

    const sandbox: Record<string, unknown> = {
      state: stateObj,
      t: (_zh: string, en: string) => en,
      esc: (s: unknown) =>
        String(s ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;'),
      fmtTime: (ms: number) => new Date(ms).toISOString(),
      switchHtml: (id: string, checked: boolean) =>
        `<input type="checkbox" id="${id}"${checked ? ' checked' : ''} />`,
      checkboxHtml: (id: string, checked: boolean, label: string) =>
        `<label><input type="checkbox" id="${id}"${checked ? ' checked' : ''} />${label}</label>`,
      toast: (msg: string, kind: string) => {
        toasts.push({ msg, kind });
      },
      navigate: () => {},
      opsEnsureState: () => {
        stateObj.legacyMigrateRemoteDraft = stateObj.legacyMigrateRemoteDraft ?? {};
        stateObj.legacyMigrateArchiveDraft = stateObj.legacyMigrateArchiveDraft ?? {};
      },
      api: async (p: string, init?: RequestInit) => {
        const r = await fetch(`${server.url}/admin/api${p}`, {
          ...init,
          headers: {
            Cookie: adminCookie,
            ...(init?.method && init.method !== 'GET' ? { 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' } : {}),
            ...(init?.headers as Record<string, string> | undefined),
          },
        });
        const data = (await r.json()) as { error?: string };
        if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
        return data;
      },
      localApi: async () => ({ computers: [] }),
      document: {
        getElementById: (id: string) => els[id] ?? null,
        querySelectorAll: () => [],
      },
      renderPartial: () => {
        renderedHtml = (sandbox.renderDiagnosticsPage as () => string)();
        syncElsFromHtml(renderedHtml);
        (sandbox.bindDiagnosticsEvents as () => void)();
      },
    };

    vm.runInNewContext(ADMIN_UI_OPS_DIAGNOSTICS_JS, sandbox);
    await (sandbox.loadDiagnostics as () => Promise<void>)();
    (sandbox.renderPartial as () => void)();

    // Verify rendered form read initial scheduler config
    expect(renderedHtml).toContain('diagSchedulerCard');
    expect(els.diagSchedEnabled?.checked).toBe(true);
    expect(els.diagSchedTickMs?.value).toBe('300000');
    expect(els.diagSchedTimeZone?.value).toBe('UTC');

    // Edit config fields in Admin UI DOM & click Save -> persists & reloads back from server
    els.diagSchedEnabled!.checked = false;
    els.diagSchedWeeklyEnabled!.checked = false;
    els.diagSchedTickMs!.value = '45000';
    els.diagSchedMinRunMs!.value = '15000';
    els.diagSchedAlertMinSamples!.value = '8';
    els.diagSchedVerMinSamples!.value = '6';
    els.diagSchedRetentionDays!.value = '45';
    els.diagSchedTimeZone!.value = 'Asia/Shanghai';

    await els.saveDiagSchedulerConfigBtn!.onclick!();

    // Confirm server readback in DOM matches saved values, running stopped because enabled=false, outbound=false
    expect(renderedHtml).toContain('data-status="ok"');
    expect(renderedHtml).toContain('running=false');
    expect(renderedHtml).toContain('outbound=false');
    expect(els.diagSchedEnabled?.checked).toBe(false);
    expect(els.diagSchedWeeklyEnabled?.checked).toBe(false);
    expect(els.diagSchedTickMs?.value).toBe('45000');
    expect(els.diagSchedAlertMinSamples?.value).toBe('8');
    expect(els.diagSchedVerMinSamples?.value).toBe('6');
    expect(els.diagSchedRetentionDays?.value).toBe('45');
    expect(els.diagSchedTimeZone?.value).toBe('Asia/Shanghai');

    // Invalid UI input shows inline error feedback + danger toast without crashing
    els.diagSchedTickMs!.value = '5';
    await els.saveDiagSchedulerConfigBtn!.onclick!();
    expect(renderedHtml).toContain('data-status="error"');
    expect(toasts.some((item) => item.kind === 'danger')).toBe(true);

    // Re-enable scheduler & invalid timezone server rejection error surfaces inline
    els.diagSchedTickMs!.value = '45000';
    els.diagSchedTimeZone!.value = 'Invalid/Timezone_Check';
    await els.saveDiagSchedulerConfigBtn!.onclick!();
    expect(renderedHtml).toContain('data-status="error"');
    expect(renderedHtml).toContain('Invalid/Timezone_Check');

    // Valid re-enable restores running=true
    els.diagSchedTimeZone!.value = 'UTC';
    els.diagSchedEnabled!.checked = true;
    await els.saveDiagSchedulerConfigBtn!.onclick!();
    expect(renderedHtml).toContain('data-status="ok"');
    expect(renderedHtml).toContain('running=true');
  });
});
