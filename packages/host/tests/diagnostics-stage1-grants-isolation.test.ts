import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertCallerCanSetBotToolPermissions,
  isPrivilegedKernelToolName,
} from '../src/connectors/manager/permissions.js';
import {
  authorizeDiagnosticToolCall,
  getLatestDiagnosticGrant,
  revokeDiagnosticGrant,
  upsertDiagnosticGrant,
} from '../src/kernel/diagnostics/grants.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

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
  const dir = makeTempDir('rokbot-diag-s1-');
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
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'alice-password-123',
    role: 'member',
  });

  const adminPair = server.auth.pair(
    {
      deviceName: 'Admin Desk',
      platform: 'desktop',
      clientDeviceId: 'adm-s1',
      username: 'admin',
      password: 'admin-password-123',
    },
    server.url,
  );
  const memberPair = server.auth.pair(
    {
      deviceName: 'Alice Desk',
      platform: 'desktop',
      clientDeviceId: 'alice-s1',
      username: 'alice',
      password: 'alice-password-123',
    },
    server.url,
  );

  // Admin login cookie for /admin/api/*
  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
  });
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  const adminCookie = setCookie.split(';')[0] ?? '';

  const mainAgent = server.db.getAgentRecord('main')!;
  server.db.insertAgent({ ...mainAgent, id: 'bot-a', ownerUserId: admin.id, name: 'AdminBotA', isActive: false });
  server.db.insertAgent({ ...mainAgent, id: 'bot-a2', ownerUserId: admin.id, name: 'AdminBotA2', isActive: false });
  server.db.insertAgent({ ...mainAgent, id: 'bot-b', ownerUserId: member.id, name: 'AliceBotB', isActive: false });
  const botA = server.db.getAgentRecord('bot-a')!;
  const botA2 = server.db.getAgentRecord('bot-a2')!;
  const botB = server.db.getAgentRecord('bot-b')!;

  return {
    server,
    admin,
    member,
    adminToken: adminPair.token,
    memberToken: memberPair.token,
    adminCookie,
    botA,
    botA2,
    botB,
  };
}

describe('diagnostics stage 1: per-bot/user/scenario isolation, grants, presets, expiry, revocation & audit', () => {
  it('denies diagnostic tools by default, exposes only scoped tools when granted, and hides/blocks immediately on expiry or revocation', async () => {
    const { server, admin, botA } = await bootTestHost();
    const tools = server.kernel.tools;

    const listNames = () => tools.getToolsForAgent(botA.id, { userId: admin.id }).map((t) => t.name);
    expect(listNames()).not.toContain('DiagnoseUsage');
    expect(listNames()).not.toContain('DiagnoseLatencyAndCache');
    expect(listNames()).not.toContain('DiagnoseSystemHealth');

    // Direct checkAutoReview & execute fail closed without a grant
    const blockedReview = tools.checkAutoReview(botA.id, admin.id, 'DiagnoseUsage', {});
    expect(blockedReview.blocked).toBe(true);
    const execDenied = await tools.execute(botA.id, admin.id, 'DiagnoseUsage', {});
    expect(execDenied.isError).toBe(true);
    expect((execDenied.output as Record<string, unknown>).code).toBe('no_grant');

    // Grant usage_readonly preset with 60s expiry
    const t0 = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(t0);

    const grant = upsertDiagnosticGrant(server.db, {
      agentId: botA.id,
      grantedByUserId: admin.id,
      preset: 'usage_readonly',
      expiresInSec: 60,
      nowMs: t0,
    });
    expect(grant.status).toBe('active');
    expect(grant.scopes).toEqual(['usage:read']);

    expect(listNames()).toContain('DiagnoseUsage');
    expect(listNames()).not.toContain('DiagnoseLatencyAndCache');
    expect(listNames()).not.toContain('DiagnoseSystemHealth');

    // Insufficient scope for DiagnoseLatencyAndCache
    const scopeDenied = await tools.execute(botA.id, admin.id, 'DiagnoseLatencyAndCache', {});
    expect(scopeDenied.isError).toBe(true);
    expect((scopeDenied.output as Record<string, unknown>).code).toBe('insufficient_scope');

    // Advance past expiration -> auto-denied at listing and execution
    vi.setSystemTime(t0 + 61_000);
    expect(listNames()).not.toContain('DiagnoseUsage');
    const expiredExec = await tools.execute(botA.id, admin.id, 'DiagnoseUsage', {});
    expect(expiredExec.isError).toBe(true);
    expect((expiredExec.output as Record<string, unknown>).code).toBe('grant_expired');

    // Re-grant full_readonly, verify active, then revoke immediately
    const fullGrant = upsertDiagnosticGrant(server.db, {
      agentId: botA.id,
      grantedByUserId: admin.id,
      preset: 'full_readonly',
      expiresInSec: 3600,
      nowMs: t0 + 62_000,
    });
    expect(fullGrant.status).toBe('active');
    expect(listNames()).toContain('DiagnoseUsage');
    expect(listNames()).toContain('DiagnoseLatencyAndCache');
    expect(listNames()).toContain('DiagnoseSystemHealth');

    const revoked = revokeDiagnosticGrant(server.db, {
      agentId: botA.id,
      revokedByUserId: admin.id,
      reason: 'incident closed',
      nowMs: t0 + 63_000,
    });
    expect(revoked.latest?.status).toBe('revoked');
    expect(listNames()).not.toContain('DiagnoseUsage');
    const revExec = await tools.execute(botA.id, admin.id, 'DiagnoseUsage', {});
    expect(revExec.isError).toBe(true);
    expect((revExec.output as Record<string, unknown>).code).toBe('grant_revoked');

    // Audit trail captures saves, invokes/denies, and revocation
    const auditTypes = server.db.listSecurityAuditLogs(50).map((e) => e.eventType);
    expect(auditTypes).toContain('diagnostic_grant_saved');
    expect(auditTypes).toContain('diagnostic_grant_revoked');
    expect(auditTypes).toContain('diagnostic_tool_denied');
  });

  it('enforces Bot, User, and Scenario isolation and never exposes raw underlying records', async () => {
    const { server, admin, member, botA, botA2, botB } = await bootTestHost();
    const now = Date.now();

    // Seed synthetic test usage across Bot A, Bot A2 (same admin user), and Bot B (member user)
    server.db.recordUsage({
      id: 'u-botA-chat',
      userId: admin.id,
      agentId: botA.id,
      providerId: 'prov-test',
      profileId: 'prof-test',
      model: 'model-a',
      scenario: 'chat',
      input: 1000,
      output: 200,
      cacheRead: 400,
      ttftMs: 120,
      latencyMs: 500,
      createdAtMs: now - 1000,
    });
    server.db.recordUsage({
      id: 'u-botA-auto',
      userId: admin.id,
      agentId: botA.id,
      providerId: 'prov-test',
      profileId: 'prof-test',
      model: 'model-a',
      scenario: 'automation',
      input: 5000,
      output: 100,
      cacheRead: 0,
      ttftMs: 300,
      latencyMs: 900,
      createdAtMs: now - 500,
    });
    server.db.recordUsage({
      id: 'u-botA2-chat',
      userId: admin.id,
      agentId: botA2.id,
      providerId: 'prov-test',
      profileId: 'prof-test',
      model: 'model-a2',
      scenario: 'chat',
      input: 9999,
      output: 999,
      createdAtMs: now - 400,
    });
    server.db.recordUsage({
      id: 'u-botB-chat',
      userId: member.id,
      agentId: botB.id,
      providerId: 'prov-test',
      profileId: 'prof-test',
      model: 'model-secret-b',
      scenario: 'chat',
      input: 7777,
      output: 777,
      createdAtMs: now - 300,
    });

    // Grant botA usage_readonly restricted to 'chat' scenario only
    upsertDiagnosticGrant(server.db, {
      agentId: botA.id,
      grantedByUserId: admin.id,
      preset: 'usage_readonly',
      allowedScenarios: ['chat'],
      allowCrossScenario: false,
      expiresInSec: 3600,
    });

    // BotA querying its own chat usage succeeds and ONLY sees BotA + chat (1000 in, 200 out), no raw rows
    const okRes = await server.kernel.tools.execute(
      botA.id,
      admin.id,
      'DiagnoseUsage',
      { range: '7d', timeZone: 'UTC' },
      { scenario: 'chat' },
    );
    expect(okRes.isError).toBeUndefined();
    const out = okRes.output as Record<string, unknown>;
    expect(out.ok).toBe(true);
    expect(out.isolation).toMatchObject({
      botId: botA.id,
      userId: admin.id,
      scenarios: ['chat'],
      rawDataAccess: false,
    });
    expect((out.totals as Record<string, unknown>).input).toBe(1000);
    expect((out.totals as Record<string, unknown>).output).toBe(200);
    expect((out.totals as Record<string, unknown>).requests).toBe(1);
    expect(out).not.toHaveProperty('items');
    expect(out).not.toHaveProperty('requests');
    expect(JSON.stringify(out)).not.toContain('u-botA-chat');
    expect(JSON.stringify(out)).not.toContain('model-a2');
    expect(JSON.stringify(out)).not.toContain('model-secret-b');

    // Cross-bot attempt blocked
    const crossBot = await server.kernel.tools.execute(
      botA.id,
      admin.id,
      'DiagnoseUsage',
      { agentId: botA2.id },
      { scenario: 'chat' },
    );
    expect(crossBot.isError).toBe(true);
    expect((crossBot.output as Record<string, unknown>).code).toBe('cross_bot_denied');

    // Cross-user attempt blocked
    const crossUser = await server.kernel.tools.execute(
      botA.id,
      admin.id,
      'DiagnoseUsage',
      { userId: member.id },
      { scenario: 'chat' },
    );
    expect(crossUser.isError).toBe(true);
    expect((crossUser.output as Record<string, unknown>).code).toBe('cross_user_denied');

    // Cross-scenario attempt blocked
    const crossScenario = await server.kernel.tools.execute(
      botA.id,
      admin.id,
      'DiagnoseUsage',
      { scenario: 'automation' },
      { scenario: 'chat' },
    );
    expect(crossScenario.isError).toBe(true);
    expect((crossScenario.output as Record<string, unknown>).code).toBe('cross_scenario_denied');

    // Even direct helper refuses wrong owner
    const ownerCheck = authorizeDiagnosticToolCall(server.db, {
      agentId: botB.id,
      userId: admin.id,
      toolName: 'DiagnoseUsage',
    });
    expect(ownerCheck.allowed).toBe(false);
    if (!ownerCheck.allowed) expect(ownerCheck.code).toBe('owner_mismatch');
  });

  it('enforces server-side admin-only permission checks on HTTP routes and tool-permissions', async () => {
    const { server, memberToken, adminCookie, botA, botB } = await bootTestHost();

    // Non-admin member cannot escalate via bot_tool_permissions
    expect(isPrivilegedKernelToolName('DiagnoseUsage')).toBe(true);
    expect(() =>
      assertCallerCanSetBotToolPermissions(server.db, 'member', {
        tools: { DiagnoseUsage: 'allow' },
      }),
    ).toThrow();

    // Member cannot access /admin/api/diagnostics/grants or /local/agents/:id/diagnostic-grant
    const memAdminRes = await fetch(`${server.url}/admin/api/diagnostics/grants`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memAdminRes.status).toBe(401);

    const memLocalRes = await fetch(`${server.url}/local/agents/${encodeURIComponent(botB.id)}/diagnostic-grant`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${memberToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ preset: 'full_readonly' }),
    });
    expect(memLocalRes.status).toBe(403);

    // Admin can grant, inspect, audit, and revoke over /admin/api
    const grantRes = await fetch(`${server.url}/admin/api/agents/${encodeURIComponent(botA.id)}/diagnostic-grant`, {
      method: 'PUT',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
      },
      body: JSON.stringify({
        preset: 'perf_readonly',
        allowedScenarios: ['chat', 'subagent'],
        allowCrossScenario: true,
        expiresInSec: 3600,
        note: 'Stage 1 test grant',
      }),
    });
    expect(grantRes.status).toBe(200);
    const grantBody = (await grantRes.json()) as { ok: boolean; grant: { preset: string; scopes: string[] } };
    expect(grantBody.ok).toBe(true);
    expect(grantBody.grant.preset).toBe('perf_readonly');
    expect(grantBody.grant.scopes).toEqual(['usage:read', 'perf:read', 'cache:read']);

    const listRes = await fetch(`${server.url}/admin/api/diagnostics/grants?agentId=${encodeURIComponent(botA.id)}`, {
      headers: { Cookie: adminCookie },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { grants: Array<{ agentId: string }> };
    expect(listBody.grants.some((g) => g.agentId === botA.id)).toBe(true);

    const revRes = await fetch(`${server.url}/admin/api/agents/${encodeURIComponent(botA.id)}/diagnostic-grant/revoke`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ reason: 'done' }),
    });
    expect(revRes.status).toBe(200);
    expect(getLatestDiagnosticGrant(server.db, botA.id)?.status).toBe('revoked');

    const auditRes = await fetch(`${server.url}/admin/api/diagnostics/audit?agentId=${encodeURIComponent(botA.id)}`, {
      headers: { Cookie: adminCookie },
    });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { entries: Array<{ eventType: string }> };
    expect(auditBody.entries.some((e) => e.eventType === 'diagnostic_grant_revoked')).toBe(true);
  });
});
