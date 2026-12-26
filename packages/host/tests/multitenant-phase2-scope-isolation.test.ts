import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { buildUsageOverview, buildUsageReport } from '../src/storage/usage.js';

describe('Multi-Tenant Phase 2: Data Plane vs Control Plane Scope Isolation', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;
  let adminToken: string;
  let adminCookie: string;
  let memberUserId: string;
  let memberToken: string;
  let memberAgentId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mt-p2-'));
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

  async function rpc(token: string, method: string, args: Record<string, unknown> = {}) {
    const res = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    return { status: res.status, body: await res.json() };
  }

  it('1. isolates admin default daily APIs (listAgents, countAgents, markAllAgentsRead) to admin own bots', async () => {
    server.db.updateAgentFields(memberAgentId, { hasUnread: true, unreadCount: 3 });

    const admList = await rpc(adminToken, 'listAgents');
    expect(admList.status).toBe(200);
    const list = admList.body as Array<{ id: string; ownerUserId?: string; ownerUsername?: string }>;
    expect(list.some((a) => a.id === 'main')).toBe(true);
    expect(list.some((a) => a.id === memberAgentId)).toBe(false);
    expect(list[0]?.ownerUserId).toBe(adminUserId);
    expect(list[0]?.ownerUsername).toBe('admin');

    const admCount = await rpc(adminToken, 'countAgents');
    expect(admCount.body).toBe(1);

    await rpc(adminToken, 'markAllAgentsRead');
    const memberBotAfter = server.db.getAgentRecord(memberAgentId)!;
    expect(memberBotAfter.hasUnread).toBe(true);
    expect(memberBotAfter.unreadCount).toBe(3);
  });

  it('2. allows admin read-only viewAsUserId inspection while blocking mutations and member viewAsUserId', async () => {
    const tenantsRes = await fetch(`${server.url}/local/admin/tenants`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(tenantsRes.status).toBe(200);
    const tenantsJson = (await tenantsRes.json()) as { tenants: Array<{ id: string; username: string; botCount: number }> };
    expect(tenantsJson.tenants.some((t) => t.id === memberUserId && t.username === 'alice' && t.botCount === 1)).toBe(true);

    const viewList = await rpc(adminToken, 'listAgents', { viewAsUserId: memberUserId });
    expect(viewList.status).toBe(200);
    const viewed = viewList.body as Array<{ id: string; ownerUserId: string }>;
    expect(viewed).toHaveLength(1);
    expect(viewed[0]?.id).toBe(memberAgentId);

    const viewGet = await rpc(adminToken, 'getAgent', { id: memberAgentId, viewAsUserId: memberUserId });
    expect(viewGet.status).toBe(200);

    // Mutations must still be denied!
    const sendMut = await rpc(adminToken, 'sendPrompt', {
      agentId: memberAgentId,
      clientNonce: 'n-cross-1',
      prompt: 'hi',
    });
    expect(sendMut.status).toBe(404);

    // Member passing viewAsUserId gets 403
    const memView = await rpc(memberToken, 'listAgents', { viewAsUserId: adminUserId });
    expect(memView.status).toBe(403);
  });

  it('3. prevents admin personal bot tools (ListAgents, search_transcripts, DeleteAgent) from crossing tenants', async () => {
    server.db.appendTranscriptEntry(memberAgentId, {
      id: 'm-secret-1',
      kind: 'send-message',
      author: { id: 'user', name: 'Alice', kind: 'user' },
      message: { type: 'text', content: 'ALICE_PRIVATE_QUOTE_999' },
      timestampMs: Date.now(),
    });

    const listTool = await server.kernel.tools.execute('main', adminUserId, 'ListAgents', {});
    expect(listTool.isError).toBeFalsy();
    const agents = (listTool.output as { agents: Array<{ id: string }> }).agents;
    expect(agents.some((a) => a.id === memberAgentId)).toBe(false);

    const searchTool = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: 'ALICE_PRIVATE_QUOTE_999',
    });
    expect(JSON.stringify(searchTool.output)).not.toContain('ALICE_PRIVATE_QUOTE_999');

    const delTool = await server.kernel.tools.execute('main', adminUserId, 'DeleteAgent', {
      agentId: memberAgentId,
    });
    expect(delTool.isError).toBe(true);
    expect(server.db.getAgentRecord(memberAgentId)).toBeTruthy();
  });

  it('4. fixes usage.ts scope=self for admin and defaults buildUsageOverview to self', () => {
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO token_usage_events (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cached_tokens, reasoning_tokens, created_at_ms)
         VALUES ('ev-adm', ?, 'main', 'p1', 'pr1', 'm1', 'chat', 'ok', 100, 50, 0, 0, ?),
                ('ev-mem', ?, ?, 'p1', 'pr1', 'm1', 'chat', 'ok', 900, 100, 0, 0, ?)`,
      )
      .run(adminUserId, now, memberUserId, memberAgentId, now);

    const selfReport = buildUsageReport(server.db, adminUserId, 'admin', {
      timeZone: 'UTC',
      range: '7d',
      scope: 'self',
      filters: {},
      offset: 0,
      limit: 50,
    });
    expect(selfReport.totals.total).toBe(150);

    const allReport = buildUsageReport(server.db, adminUserId, 'admin', {
      timeZone: 'UTC',
      range: '7d',
      scope: 'all',
      filters: {},
      offset: 0,
      limit: 50,
    });
    expect(allReport.totals.total).toBe(1150);

    const selfOverview = buildUsageOverview(server.db, adminUserId, 'admin', 'UTC', '7d');
    expect(selfOverview.total).toBe(150);
    const allOverview = buildUsageOverview(server.db, adminUserId, 'admin', 'UTC', '7d', undefined, 'all');
    expect(allOverview.total).toBe(1150);
  });

  it('5. scopes setActiveAgent per user so member switching does not clear admin is_active', () => {
    server.db.setActiveAgent('main');
    server.db.setActiveAgent(memberAgentId);
    expect(server.db.getAgentRecord('main')!.isActive).toBe(true);
    expect(server.db.getAgentRecord(memberAgentId)!.isActive).toBe(true);
  });

  it('6. cleans up disk dirs, memory, settings, and box overrides on user deletion and clears admin_trusted on demotion', async () => {
    const secondAdmin = server.auth.createUser({
      username: 'adm2',
      displayName: 'Admin 2',
      password: 'admin2-password-123',
      role: 'admin',
    });
    const adm2Agent = server.db.listOwnedAgentRecords(secondAdmin.id)[0]!;
    const adm2Dir = path.join(server.db.agentsDir, adm2Agent.id);
    fs.mkdirSync(adm2Dir, { recursive: true });
    fs.writeFileSync(path.join(adm2Dir, 'note.txt'), 'secret');
    server.db.setUserMemory(secondAdmin.id, 'adm2 memory');
    server.auth.pair(
      { deviceName: 'Adm2 Desk', platform: 'desktop', clientDeviceId: 'adm2-d', username: 'adm2', password: 'admin2-password-123' },
      server.url,
    );

    // Demote adm2 -> member
    const demoteRes = await fetch(`${server.url}/admin/api/users/${secondAdmin.id}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ role: 'member' }),
    });
    expect(demoteRes.status).toBe(200);
    const adm2Devs = server.db.db
      .prepare('SELECT admin_trusted FROM devices WHERE user_id = ?')
      .all(secondAdmin.id) as Array<{ admin_trusted: number }>;
    expect(adm2Devs.every((d) => d.admin_trusted === 0)).toBe(true);

    // Delete adm2
    const delRes = await fetch(`${server.url}/admin/api/users/${secondAdmin.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(adm2Dir)).toBe(false);
    expect(fs.existsSync(server.db.getUserMemoryPath(secondAdmin.id))).toBe(false);
  });

  it('7. prevents concurrent TOCTOU overshoot on invite maxUses=1', async () => {
    const invRes = await fetch(`${server.url}/admin/api/invites`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ label: 'Single Use', role: 'member', maxUses: 1 }),
    });
    const invJson = (await invRes.json()) as { invite: { token: string } };
    const tok = invJson.invite.token;

    const [r1, r2] = await Promise.all([
      fetch(`${server.url}/invite/${encodeURIComponent(tok)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'race1', password: 'password-1234', displayName: 'Race 1' }),
      }),
      fetch(`${server.url}/invite/${encodeURIComponent(tok)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'race2', password: 'password-1234', displayName: 'Race 2' }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).toBeGreaterThanOrEqual(400);
  });
});
