import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyAutoReviewAction } from '../src/kernel/auto-review.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Multi-Tenant Phase 3: Policy, Quotas & Box Isolation', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;
  let adminToken: string;
  let adminCookie: string;
  let memberUserId: string;
  let memberToken: string;
  let memberAgentId: string;
  let member2UserId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mt-p3-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    await server.start(false);

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Boss',
      password: 'admin-password-123',
    });
    adminUserId = admin.id;
    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
    });
    memberUserId = member.id;
    const member2 = server.auth.createUser({
      username: 'bob',
      displayName: 'Bob',
      password: 'bob-password-123',
      role: 'member',
    });
    member2UserId = member2.id;

    adminToken = server.auth.pair(
      { deviceName: 'Admin Desk', platform: 'desktop', clientDeviceId: 'adm-d1', username: 'admin', password: 'admin-password-123' },
      server.url,
    ).token;
    memberToken = server.auth.pair(
      { deviceName: 'Alice Phone', platform: 'ios', clientDeviceId: 'ali-p1', username: 'alice', password: 'alice-password-123' },
      server.url,
    ).token;

    const admLogin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    adminCookie = (admLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
    memberAgentId = server.db.listOwnedAgentRecords(memberUserId)[0]!.id;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. enforces admin global block rule over member bot_tool_permissions allow (including box_browser_* & CopyToBox)', () => {
    server.connectors.setBotToolPermissions(memberAgentId, {
      mode: 'custom',
      tools: {
        box_exec: 'allow',
        box_browser_navigate: 'allow',
        CopyToBox: 'allow',
      },
    });
    server.connectors.createAutoApproveRule(
      {
        name: 'Global block dangerous box_exec',
        instruction: '*',
        action: 'block',
        enabled: true,
        toolNames: ['box_exec', 'box_browser_navigate', 'CopyToBox'],
      },
      { userId: adminUserId, role: 'admin' },
    );

    for (const toolName of ['box_exec', 'box_browser_navigate', 'CopyToBox']) {
      const check = server.kernel.tools.checkAutoReview(
        memberAgentId,
        memberUserId,
        toolName,
        toolName === 'box_exec' ? { command: 'echo hi' } : { url: 'https://example.com' },
      );
      expect(check.blocked, `${toolName} should be blocked by global rule`).toBe(true);
    }
  });

  it('2. prevents member from bypassing HIGH_RISK_SHELL_PATTERNS via auto_approve_rules or admin opt-out', async () => {
    // Admin disables high-risk command approval toggle globally/for admin
    server.db.setHostSettings(adminUserId, 'admin', { highRiskCommandApprovalEnabled: false });

    // Member creates an allow rule for box_exec
    server.connectors.createAutoApproveRule(
      {
        name: 'Allow all exec',
        instruction: 'Allow everything',
        action: 'allow',
        enabled: true,
        toolNames: ['box_exec'],
      },
      { userId: memberUserId, role: 'member' },
    );

    const memberRes = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      agentId: memberAgentId,
      userId: memberUserId,
      toolName: 'box_exec',
      args: { command: 'rm -rf /important' },
    });
    expect(memberRes.decision).toBe('ask');
    expect(memberRes.source).toBe('heuristic');

    // Admin with toggle explicitly disabled retains opt-out
    const adminRes = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      agentId: 'main',
      userId: adminUserId,
      toolName: 'box_exec',
      args: { command: 'rm -rf /important' },
    });
    expect(adminRes.decision).not.toBe('ask');
  });

  it('3. enforces scoped auto_approve_rules so member does not inherit admin allow rules', async () => {
    server.connectors.createAutoApproveRule(
      {
        name: 'Admin allow echo',
        instruction: 'Auto allow box_exec for admin',
        action: 'allow',
        enabled: true,
        toolNames: ['box_exec'],
      },
      { userId: adminUserId, role: 'admin' },
    );

    const memberRules = server.connectors.listAutoApproveRules({ userId: memberUserId, role: 'member' });
    expect(memberRules.some((r) => r.name === 'Admin allow echo')).toBe(false);

    const adminRules = server.connectors.listAutoApproveRules({ userId: adminUserId, role: 'admin' });
    expect(adminRules.some((r) => r.name === 'Admin allow echo')).toBe(true);
  });

  it('4. manages user_quotas via admin API and enforces allowedProfileIds & mediaRpmLimit', async () => {
    const putRes = await fetch(`${server.url}/admin/api/users/${memberUserId}/quota`, {
      method: 'PUT',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
      },
      body: JSON.stringify({
        enabled: true,
        allowedProfileIds: ['demo-only-profile'],
        dailySpendLimitUsd: 5,
        dailyTokenLimit: 10000,
        concurrencyLimit: 1,
        mediaRpmLimit: 2,
      }),
    });
    expect(putRes.status).toBe(200);

    const getRes = await fetch(`${server.url}/admin/api/users/${memberUserId}/quota`, {
      headers: { Cookie: adminCookie },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      quota: { allowedProfileIds: string[] | null; mediaRpmLimit: number | null; dailySpendLimitUsd: number | null };
    };
    expect(getBody.quota.allowedProfileIds).toEqual(['demo-only-profile']);
    expect(getBody.quota.mediaRpmLimit).toBe(2);
    expect(getBody.quota.dailySpendLimitUsd).toBe(5);

    // disallowed profile rejected on setBotModelRoute
    const routeRes = await fetch(`${server.url}/api/setBotModelRoute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: memberAgentId,
        profileId: 'forbidden-profile',
      }),
    });
    expect(routeRes.status).toBeGreaterThanOrEqual(400);

    // mediaRpmLimit=2 enforced on /local/search
    const s1 = await fetch(`${server.url}/local/search?q=hello`, { headers: { Authorization: `Bearer ${memberToken}` } });
    const s2 = await fetch(`${server.url}/local/search?q=hello`, { headers: { Authorization: `Bearer ${memberToken}` } });
    const s3 = await fetch(`${server.url}/local/search?q=hello`, { headers: { Authorization: `Bearer ${memberToken}` } });
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    expect(s3.status).toBe(429);

    // Admin is exempt from member mediaRpmLimit
    const a1 = await fetch(`${server.url}/local/search?q=hello`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(a1.status).toBe(200);
  });

  it('5. fails closed on per-user box policy for unassigned member and allows assigned member', () => {
    const aliceBox = server.boxManager.addRegisteredBox({
      id: 'alice-box',
      name: 'Alice Box',
      kind: 'remote',
      url: 'https://box-alice.example.com',
      vncBaseUrl: 'https://box-alice.example.com',
    });
    server.boxManager.updateTenantBoxPolicy({ mode: 'per-user' });
    server.boxManager.updateUserBoxConfig(memberUserId, { executionBoxId: aliceBox.id });
    const bobAgentId = server.db.listOwnedAgentRecords(member2UserId)[0]!.id;

    // Bob is unassigned under per-user -> must fail closed (kind: 'unavailable', isDisabled: true)
    const bobResolved = server.boxManager.resolveBoxForAgent(bobAgentId, member2UserId);
    expect(bobResolved.kind).toBe('unavailable');
    const bobVnc = server.boxManager.getVncTargetForTicket({
      slot: 'desktop',
      agentId: bobAgentId,
      token: 't',
      userId: member2UserId,
    });
    expect(bobVnc.isDisabled).toBe(true);

    // Alice has an assigned box -> resolves normally
    const aliceResolved = server.boxManager.resolveBoxForAgent(memberAgentId, memberUserId);
    expect(aliceResolved.kind).toBe('box');
    expect(aliceResolved.boxId).toBe(aliceBox.id);
  });

  it('6. enforces fixed absolute VNC ticket TTL and blocks member on host VNC HTTP route', async () => {
    const ticket = server.boxManager.issueVncTicket(memberAgentId, 'desktop', '1', {
      userId: memberUserId,
    });
    const first = server.boxManager.validateVncTicket(ticket);
    expect(first).not.toBeNull();
    const exp1 = first!.expiresAtMs;
    const second = server.boxManager.validateVncTicket(ticket);
    expect(second?.expiresAtMs).toBe(exp1);

    // Force host mode via admin API and verify member receives 403 on host VNC
    const boxCfgRes = await fetch(`${server.url}/admin/api/box/config`, {
      method: 'PUT',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
      },
      body: JSON.stringify({ mode: 'host' }),
    });
    expect(boxCfgRes.status).toBe(200);
    server.db.setHostSettings(adminUserId, 'admin', {
      tenantBoxPolicy: { mode: 'shared' },
    });
    const vncRes = await fetch(`${server.url}/vnc/desktop/vnc.html?ticket=${encodeURIComponent(ticket)}`);
    expect([403, 503]).toContain(vncRes.status);
  });

  it('7. rejects box_glob path traversal outside workspace', async () => {
    const res = await server.kernel.tools.execute(
      memberAgentId,
      memberUserId,
      'box_glob',
      { path: '/workspace', pattern: '../../etc/passwd' },
    );
    expect(res.isError).toBe(true);
  });

  it('8. accepts chunked chat file uploads larger than 25MB with streaming disk commit', async () => {
    const totalSize = 26 * 1024 * 1024;
    const chunkSize = 2 * 1024 * 1024;
    const uploadId = 'big-file-upload-1';
    const chunkB64 = Buffer.alloc(chunkSize, 0x41).toString('base64');
    let committedPath: string | undefined;

    for (let offset = 0; offset < totalSize; offset += chunkSize) {
      const res = await fetch(`${server.url}/api/uploadAttachmentChunk`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: memberAgentId,
          uploadId,
          filename: 'big-archive.bin',
          offset,
          totalSize,
          bytesBase64: chunkB64,
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { committedPath?: string };
      if (body.committedPath) committedPath = body.committedPath;
    }

    expect(committedPath).toBeTruthy();
    expect(fs.statSync(committedPath!).size).toBe(totalSize);
  });
});
