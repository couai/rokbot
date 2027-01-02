import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateAndUpdateAlerts } from '../src/kernel/diagnostics/alerts.js';
import {
  buildBotIsolatedUsageDiagnostic,
  getLatestDiagnosticGrant,
  revokeDiagnosticGrant,
  upsertDiagnosticGrant,
} from '../src/kernel/diagnostics/grants.js';
import {
  getPluginAndConnectorHealth,
  recordDiagnosticSourceOutcome,
} from '../src/kernel/diagnostics/health-errors.js';
import {
  attributePrefixChanges,
  computeBlockFingerprints,
} from '../src/kernel/diagnostics/prefix-attribution.js';
import {
  generatePeriodicDiagnosticReport,
  listDiagnosticReports,
} from '../src/kernel/diagnostics/reports.js';
import {
  queryTurnDiagnostics,
  recordTurnDiagnostic,
} from '../src/kernel/diagnostics/turn-telemetry.js';
import { messageDigest } from '../src/kernel/engine/context-cache-tracker.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { buildUsageReport } from '../src/storage/usage.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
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

describe('diagnostics stage 5: isolated cross-tenant, revocation, legacy compatibility, performance overhead & regression', () => {
  it('enforces strict multi-tenant isolation across users, bots, connectors, alerts, reports, and immediate revocation', async () => {
    const dir = makeTempDir('rokbot-diag-s5-iso-');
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
    const alice = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
    });
    const bob = server.auth.createUser({
      username: 'bob',
      displayName: 'Bob',
      password: 'bob-password-123',
      role: 'member',
    });

    const aliceToken = server.auth.pair(
      { deviceName: 'Alice', platform: 'desktop', clientDeviceId: 'a-s5', username: 'alice', password: 'alice-password-123' },
      server.url,
    ).token;
    const bobToken = server.auth.pair(
      { deviceName: 'Bob', platform: 'desktop', clientDeviceId: 'b-s5', username: 'bob', password: 'bob-password-123' },
      server.url,
    ).token;

    const mainAgent = server.db.getAgentRecord('main')!;
    server.db.insertAgent({ ...mainAgent, id: 'alice-bot', ownerUserId: alice.id, name: 'AliceBot', isActive: false });
    server.db.insertAgent({ ...mainAgent, id: 'bob-bot', ownerUserId: bob.id, name: 'BobBot', isActive: false });

    const now = Date.now();
    // Seed private Bob connector + Bob error + Bob alert + Bob turn telemetry + Bob usage
    server.db.db
      .prepare(
        `INSERT INTO connectors (id, name, kind, category, enabled, config_json, tools_json, status, owner_user_id, shared_with_members, created_at_ms, updated_at_ms)
         VALUES ('conn-bob-private', 'BobSecretCRM', 'http-api', 'custom', 1, '{}', '[]', 'error', ?, 0, ?, ?)`,
      )
      .run(bob.id, now, now);
    recordDiagnosticSourceOutcome(server.db, {
      source: 'connector',
      sourceId: 'conn-bob-private',
      ok: false,
      latencyMs: 90,
      agentId: 'bob-bot',
      userId: bob.id,
      error: 'Bob private failure sk-bob-secret-1111',
      nowMs: now,
    });
    evaluateAndUpdateAlerts(server.db, {
      dedupKey: 'error_spike:bob-bot:chat',
      kind: 'error_spike',
      severity: 'critical',
      agentId: 'bob-bot',
      userId: bob.id,
      scenario: 'chat',
      sampleCount: 10,
      minSamples: 5,
      metricValue: 0.8,
      thresholdValue: 0.25,
      summary: 'Bob private alert',
      nowMs: now,
    });
    recordTurnDiagnostic(server.db, {
      turnId: 'bob-turn',
      requestId: 'bob-req',
      agentId: 'bob-bot',
      botId: 'bob-bot',
      userId: bob.id,
      scenario: 'chat',
      stepIndex: 0,
      providerId: 'prov-bob',
      profileId: 'prof-bob',
      model: 'bob-exclusive-model',
      apiFormat: 'openai',
      status: 'ok',
      errorCategory: null,
      promptAssemblyMs: 10,
      firstEventMs: 50,
      firstEventKind: 'text',
      firstVisibleTextMs: 50,
      ttftMs: 50,
      reasoningMs: null,
      generationMs: 100,
      toolExecutionMs: null,
      totalDurationMs: 150,
      retryCount: 0,
      failoverCount: 0,
      inputTokens: 1000,
      outputTokens: 100,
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
      hostVersion: '0.3.15',
      createdAtMs: now,
    });
    server.db.recordUsage({
      id: 'bob-usage-1',
      userId: bob.id,
      agentId: 'bob-bot',
      providerId: 'prov-bob',
      profileId: 'prof-bob',
      model: 'bob-exclusive-model',
      scenario: 'chat',
      input: 4242,
      output: 121,
      createdAtMs: now,
    });

    // Grant AliceBot full_readonly
    upsertDiagnosticGrant(server.db, {
      agentId: 'alice-bot',
      grantedByUserId: admin.id,
      preset: 'full_readonly',
      expiresInSec: 3600,
    });

    // AliceBot tools cannot see Bob's data
    const aliceUsage = await server.kernel.tools.execute('alice-bot', alice.id, 'DiagnoseUsage', {}, { scenario: 'chat' });
    expect(aliceUsage.isError).toBeUndefined();
    expect(JSON.stringify(aliceUsage.output)).not.toContain('bob-exclusive-model');
    expect((aliceUsage.output as { totals: { input: number } }).totals.input).toBe(0);

    const alicePerf = await server.kernel.tools.execute('alice-bot', alice.id, 'DiagnoseLatencyAndCache', {}, { scenario: 'chat' });
    expect(alicePerf.isError).toBeUndefined();
    expect((alicePerf.output as { totalSteps: number }).totalSteps).toBe(0);

    const aliceHealth = await server.kernel.tools.execute('alice-bot', alice.id, 'DiagnoseSystemHealth', {}, { scenario: 'chat' });
    expect(aliceHealth.isError).toBeUndefined();
    const healthJson = JSON.stringify(aliceHealth.output);
    expect(healthJson).not.toContain('BobSecretCRM');
    expect(healthJson).not.toContain('Bob private alert');
    expect(healthJson).not.toContain('sk-bob-secret-1111');

    // Alice HTTP routes cannot query Bob's agent or escalate scope=all
    const aliceQueryBob = await fetch(`${server.url}/local/diagnostics/turns?agentId=bob-bot`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect([403, 404]).toContain(aliceQueryBob.status);

    const aliceScopeAll = await fetch(`${server.url}/local/diagnostics/turns?scope=all`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceScopeAll.status).toBe(200);
    const aliceScopeAllBody = (await aliceScopeAll.json()) as { totalSteps: number };
    expect(aliceScopeAllBody.totalSteps).toBe(0);

    const aliceHealthHttp = await fetch(`${server.url}/local/diagnostics/health?scope=all`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceHealthHttp.status).toBe(200);
    expect(JSON.stringify(await aliceHealthHttp.json())).not.toContain('BobSecretCRM');

    // Background scheduler sweep + global periodic report remain strictly isolated from Alice's tenant view
    server.kernel.diagnosticScheduler.tick(now + 1_000, { force: true });
    const aliceAfterSched = await server.kernel.tools.execute('alice-bot', alice.id, 'DiagnoseSystemHealth', {}, { scenario: 'chat' });
    expect(aliceAfterSched.isError).toBeUndefined();
    const aliceAfterJson = JSON.stringify(aliceAfterSched.output);
    expect(aliceAfterJson).not.toContain('BobSecretCRM');
    expect(aliceAfterJson).not.toContain('Bob private alert');
    expect((aliceAfterSched.output as { reports: unknown[] }).reports.length).toBe(0);

    const aliceHttpAfterSched = await fetch(`${server.url}/local/diagnostics/health`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceHttpAfterSched.status).toBe(200);
    const aliceHttpBody = (await aliceHttpAfterSched.json()) as { alerts: unknown[]; reports: unknown[] };
    expect(JSON.stringify(aliceHttpBody)).not.toContain('BobSecretCRM');
    expect(aliceHttpBody.reports.length).toBe(0);

    // Bob cannot hijack Alice's bot grant
    const bobRevokeAttempt = await fetch(`${server.url}/local/agents/alice-bot/diagnostic-grant/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect([403, 404]).toContain(bobRevokeAttempt.status);

    // Revoke AliceBot -> immediate denial across all 3 diagnostic tools
    revokeDiagnosticGrant(server.db, {
      agentId: 'alice-bot',
      revokedByUserId: admin.id,
      reason: 'Stage 5 immediate revocation check',
    });
    for (const toolName of ['DiagnoseUsage', 'DiagnoseLatencyAndCache', 'DiagnoseSystemHealth']) {
      expect(server.kernel.tools.getToolsForAgent('alice-bot', { userId: alice.id }).map((t) => t.name)).not.toContain(toolName);
      const res = await server.kernel.tools.execute('alice-bot', alice.id, toolName, {}, { scenario: 'chat' });
      expect(res.isError).toBe(true);
      expect((res.output as { code: string }).code).toBe('grant_revoked');
    }
  });

  it('migrates legacy pre-diagnostics SQLite DB idempotently without losing data or coercing missing nulls to zero', () => {
    const dir = makeTempDir('rokbot-diag-s5-legacy-');
    const dbPath = path.join(dir, 'host.db');
    const now = Date.now();

    // Create a minimal legacy DB with pre-diagnostics usage_ledger & token_usage_events (no scenario column, no diagnostics tables)
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
        role TEXT NOT NULL, password_hash TEXT NOT NULL, avatar_data_url TEXT,
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'assistant', avatar_path TEXT,
        avatar_version INTEGER NOT NULL DEFAULT 1, avatar_shape TEXT NOT NULL DEFAULT 'circle',
        avatar_color TEXT NOT NULL DEFAULT 'blue', is_active INTEGER NOT NULL DEFAULT 0,
        is_running INTEGER NOT NULL DEFAULT 0, is_composing_message INTEGER NOT NULL DEFAULT 0,
        has_unread INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0,
        last_viewed_at_ms INTEGER NOT NULL DEFAULT 0, last_activity_at_ms INTEGER NOT NULL DEFAULT 0,
        awaiting_user_response_json TEXT, active_progress_json TEXT,
        notifications_enabled INTEGER NOT NULL DEFAULT 1, notify_on_updates_enabled INTEGER NOT NULL DEFAULT 1,
        is_hidden_from_sidebar INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'user',
        is_group INTEGER NOT NULL DEFAULT 0, voice_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE usage_ledger (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, agent_id TEXT NOT NULL, provider_id TEXT NOT NULL,
        profile_id TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'chat',
        status TEXT NOT NULL DEFAULT 'ok', input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE token_usage_events (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, agent_id TEXT NOT NULL, provider_id TEXT NOT NULL,
        profile_id TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'chat',
        status TEXT NOT NULL DEFAULT 'ok', input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER, cost_usd REAL,
        created_at_ms INTEGER NOT NULL
      );
    `);
    raw.prepare("INSERT INTO users (id, username, display_name, role, password_hash, created_at_ms, updated_at_ms) VALUES ('u-leg', 'legacy', 'Legacy', 'admin', 'hash', ?, ?)").run(now, now);
    raw.prepare("INSERT INTO agents (id, owner_user_id, name, created_at_ms, updated_at_ms) VALUES ('bot-leg', 'u-leg', 'LegacyBot', ?, ?)").run(now, now);
    raw.prepare("INSERT INTO token_usage_events (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cached_tokens, reasoning_tokens, latency_ms, cost_usd, created_at_ms) VALUES ('ev-leg', 'u-leg', 'bot-leg', 'p1', 'pr1', 'legacy-m', 'chat', 'ok', 500, 100, 0, 0, NULL, NULL, ?)").run(now - 1000);
    raw.close();

    // Open twice via HostDatabase to ensure idempotent migration
    const db1 = new HostDatabase(dir);
    db1.close();
    const db2 = new HostDatabase(dir);
    cleanups.push(() => db2.close());

    const rep = buildUsageReport(db2, 'u-leg', 'admin', {
      timeZone: 'UTC',
      range: '7d',
      scope: 'all',
      filters: {},
      offset: 0,
      limit: 50,
    });
    expect(rep.totals.requests).toBe(1);
    expect(rep.totals.ttftCoverage).toBe(0);
    expect(rep.totals.avgTtftMs).toBeNull();
    expect(rep.totals.avgDurationMs).toBeNull();
    expect(rep.totals.cacheReportingCoverage).toBeNull();
    expect(rep.items[0]!.scenario).toBeNull();

    // Grant & isolated diagnostic work seamlessly on migrated DB
    upsertDiagnosticGrant(db2, {
      agentId: 'bot-leg',
      grantedByUserId: 'u-leg',
      preset: 'full_readonly',
    });
    expect(getLatestDiagnosticGrant(db2, 'bot-leg')?.status).toBe('active');
    const iso = buildBotIsolatedUsageDiagnostic(db2, {
      agentId: 'bot-leg',
      userId: 'u-leg',
      allowedScenarios: null,
    });
    expect(iso.totals.requests).toBe(1);
    expect(iso.totals.avgTtftMs).toBeNull();

    const td = queryTurnDiagnostics(db2, { agentId: 'bot-leg', userId: 'u-leg' });
    expect(td.totalSteps).toBe(0);
    expect(td.ttft.avgMs).toBeNull();
    expect(td.firstEvent.avgMs).toBeNull();
    expect(td.cache.coverage).toBeNull();

    const health = getPluginAndConnectorHealth(db2, { role: 'admin' });
    expect(health.summary.total).toBeGreaterThanOrEqual(0);
    const localRep = generatePeriodicDiagnosticReport(db2, {
      reportType: 'periodic_daily',
      hostVersion: '0.3.15',
      agentId: 'bot-leg',
      userId: 'u-leg',
    });
    expect(localRep.outboundDispatched).toBe(false);
    expect(listDiagnosticReports(db2).length).toBe(1);
  });

  it('keeps diagnostic attribution and SQLite telemetry overhead low across 500 synthetic steps', () => {
    const dir = makeTempDir('rokbot-diag-s5-perf-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const msgs: ChatMessage[] = [
      { role: 'system', content: 'Benchmark system prompt for performance overhead verification.' },
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: 'Turn 2' },
    ];
    const digests = msgs.map(messageDigest);
    const now = Date.now();
    const iterations = 500;

    const start = performance.now();
    let prevBlocks: ReturnType<typeof computeBlockFingerprints> | undefined;
    let prevFp:
      | {
          providerId: string;
          model: string;
          effort: string;
          toolsDigest: string;
          messageDigests: string[];
          compactionSeq: number;
          committedAtMs: number;
        }
      | undefined;

    for (let i = 0; i < iterations; i++) {
      const blocks = computeBlockFingerprints({
        messages: msgs,
        messageDigests: digests,
        toolsDigest: 'tools-perf-digest',
        toolCount: 8,
      });
      const fp = {
        providerId: 'prov-perf',
        model: 'model-perf',
        effort: 'default',
        toolsDigest: 'tools-perf-digest',
        messageDigests: digests,
        compactionSeq: 0,
        committedAtMs: now + i,
      };
      const attr = attributePrefixChanges({
        prevFingerprint: prevFp,
        prevBlocks,
        curFingerprint: fp,
        curBlocks: blocks,
        prefixStatus: prevFp ? 'warm-append' : 'cold-start',
        rebuildReason: 'none',
        cacheBreakReason: null,
        cacheReported: true,
        inputTokens: 4500,
        cacheReadTokens: prevFp ? 4000 : 0,
        cacheWriteTokens: prevFp ? 500 : 4500,
        cacheHitRate: prevFp ? 0.88 : 0,
        nowMs: now + i,
        retentionMs: 300_000,
      });
      recordTurnDiagnostic(db, {
        turnId: `perf-turn-${Math.floor(i / 2)}`,
        requestId: `perf-req-${i}`,
        agentId: 'main',
        botId: 'main',
        userId: 'u-perf',
        scenario: 'chat',
        stepIndex: i % 2,
        providerId: 'prov-perf',
        profileId: 'prof-perf',
        model: 'model-perf',
        apiFormat: 'openai',
        status: 'ok',
        errorCategory: null,
        promptAssemblyMs: 3,
        firstEventMs: 40 + (i % 20),
        firstEventKind: 'text',
        firstVisibleTextMs: 45 + (i % 20),
        ttftMs: 45 + (i % 20),
        reasoningMs: null,
        generationMs: 120,
        toolExecutionMs: null,
        totalDurationMs: 165,
        retryCount: 0,
        failoverCount: 0,
        inputTokens: 4500,
        outputTokens: 120,
        reasoningTokens: 0,
        cacheReadTokens: prevFp ? 4000 : 0,
        cacheWriteTokens: prevFp ? 500 : 4500,
        cacheReported: true,
        cacheHitRate: prevFp ? 0.88 : 0,
        prefixStatus: attr.facts.prefixStatus,
        blockFingerprints: attr.fingerprints,
        changedBlocks: attr.changedBlocks,
        attributionFacts: attr.facts,
        attributionHypotheses: attr.hypotheses,
        hostVersion: '0.3.15',
        createdAtMs: now + i,
      });
      prevBlocks = blocks;
      prevFp = fp;
    }
    const writeElapsedMs = performance.now() - start;

    const queryStart = performance.now();
    const queried = queryTurnDiagnostics(db, {
      agentId: 'main',
      userId: 'u-perf',
      scenario: 'chat',
      limit: 50,
    });
    const queryElapsedMs = performance.now() - queryStart;

    expect(queried.totalSteps).toBe(500);
    expect(writeElapsedMs / iterations).toBeLessThan(5);
    expect(queryElapsedMs).toBeLessThan(500);
  });
});
