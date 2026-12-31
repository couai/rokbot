import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Bot Tool Permissions Authorization & Ceiling Enforcement (w29)', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;
  let adminToken: string;
  let memberUserId: string;
  let memberToken: string;
  let memberAgentId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-perm-authz-w29-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, boxMode: 'host' });
    await server.start(false);

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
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
      {
        deviceName: 'Admin Desk',
        platform: 'desktop',
        clientDeviceId: 'adm-w29',
        username: 'admin',
        password: 'admin-password-123',
      },
      server.url,
    ).token;

    memberToken = server.auth.pair(
      {
        deviceName: 'Alice Desk',
        platform: 'desktop',
        clientDeviceId: 'ali-w29',
        username: 'alice',
        password: 'alice-password-123',
      },
      server.url,
    ).token;

    memberAgentId = server.db.listOwnedAgentRecords(memberUserId)[0]!.id;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects non-admin member with 403 across all mutation endpoints/RPCs when attempting privilege escalation', async () => {
    server.connectors.installConnector({
      id: 'custom-local-stdio',
      name: 'Custom Stdio',
      kind: 'stdio',
      command: 'node',
      args: ['-e', '0'],
      enabled: true,
      ownerUserId: null,
    });

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { defaultLevel: 'allow' },
      { connectors: { box: 'allow' } },
      { connectors: { conn_box: 'allow' } },
      { connectors: { computer: 'allow' } },
      { connectors: { 'cua-driver': 'allow' } },
      { connectors: { 'mcp-filesystem': 'allow' } },
      { connectors: { 'custom-local-stdio': 'allow' } },
      { connectorId: 'box', permission: 'allow' },
      { serverId: 'computer', permission: 'allow' },
      { connectorId: 'cua-driver', permission: 'allow' },
      { connectorId: 'mcp-git', permission: 'allow' },
      { tools: { box_exec: 'allow' } },
      { tools: { await_shell: 'allow' } },
      { tools: { box_write_file: 'allow' } },
      { tools: { box_edit_file: 'allow' } },
      { tools: { edit_files_batch: 'allow' } },
      { tools: { computer_act: 'allow' } },
      { tools: { acp_run: 'allow' } },
      { tools: { box__box_exec: 'allow' } },
      { tools: { conn_box__box_exec: 'allow' } },
      { tools: { local_exec: 'allow' } },
      { toolName: 'box_exec', permission: 'allow' },
      { toolName: 'await_shell', permission: 'allow' },
      { toolName: 'computer_act', permission: 'allow' },
      { connectorId: 'box', toolName: 'custom_box_tool', permission: 'allow' },
    ];

    const mutationTargets: Array<{ method: string; url: string; includeAgentId: boolean }> = [
      { method: 'POST', url: `${server.url}/local/agents/${memberAgentId}/tool-permissions`, includeAgentId: false },
      { method: 'PUT', url: `${server.url}/local/agents/${memberAgentId}/tool-permissions`, includeAgentId: false },
      { method: 'PATCH', url: `${server.url}/local/agents/${memberAgentId}/tool-permissions`, includeAgentId: false },
      { method: 'POST', url: `${server.url}/local/mobile-rpc/SetRokBotMcpToolPermissions`, includeAgentId: true },
      { method: 'POST', url: `${server.url}/api/agents.toolPermissions.set`, includeAgentId: true },
      { method: 'POST', url: `${server.url}/api/SetRokBotMcpToolPermissions`, includeAgentId: true },
    ];

    for (const target of mutationTargets) {
      for (const payload of forbiddenPayloads) {
        const res = await fetch(target.url, {
          method: target.method,
          headers: {
            Authorization: `Bearer ${memberToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(target.includeAgentId ? { agentId: memberAgentId, ...payload } : payload),
        });
        expect(res.status, `${target.method} ${target.url} with ${JSON.stringify(payload)}`).toBe(403);
      }
    }

    // Confirm nothing was mutated on the member bot
    const stored = server.connectors.getBotToolPermissions(memberAgentId);
    expect(stored.defaultLevel).toBe('ask');
    expect(stored.tools).toEqual({});
    expect(stored.connectors).toEqual({});
  });

  it('allows non-admin member to tighten local permissions and configure non-privileged external MCP connectors', async () => {
    server.connectors.installConnector({
      id: 'github-cloud',
      name: 'GitHub Cloud',
      kind: 'mcp-http',
      url: 'https://mcp.example.com/github',
      enabled: true,
      ownerUserId: null,
      sharedWithMembers: true,
    });

    const tightenRes = await fetch(`${server.url}/local/agents/${memberAgentId}/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultLevel: 'deny',
        connectors: { box: 'deny', computer: 'ask', 'github-cloud': 'allow' },
        tools: {
          box_exec: 'deny',
          await_shell: 'ask',
          computer_act: 'deny',
          'github-cloud__list_issues': 'allow',
        },
      }),
    });
    expect(tightenRes.status).toBe(200);
    const tightened = (await tightenRes.json()) as {
      defaultLevel: string;
      connectors: Record<string, string>;
      tools: Record<string, string>;
    };
    expect(tightened.defaultLevel).toBe('deny');
    expect(tightened.connectors.box).toBe('deny');
    expect(tightened.connectors.computer).toBe('ask');
    expect(tightened.connectors['github-cloud']).toBe('allow');
    expect(tightened.tools.box_exec).toBe('deny');
    expect(tightened.tools.await_shell).toBe('ask');
    expect(tightened.tools.computer_act).toBe('deny');
    expect(tightened.tools['github-cloud__list_issues']).toBe('allow');

    const singleConnRes = await fetch(`${server.url}/api/agents.toolPermissions.set`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: memberAgentId,
        connectorId: 'slack-cloud',
        permission: 'allow',
      }),
    });
    expect(singleConnRes.status).toBe(200);
    expect(server.connectors.getBotToolPermissions(memberAgentId).connectors['slack-cloud']).toBe('allow');

    // Non-privileged MCP connector 'allow' works even when localToolPermission is 'never'
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'never' });
    const mcpDecision = server.connectors.resolveToolPermission({
      agentId: memberAgentId,
      userId: memberUserId,
      toolName: 'list_issues',
      connectorId: 'github-cloud',
    });
    expect(mcpDecision.decision).toBe('allow');
  });

  it('allows admin user to configure privileged per-bot permissions across all endpoints and RPCs', async () => {
    const res1 = await fetch(`${server.url}/local/agents/main/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultLevel: 'allow',
        connectors: { box: 'allow', computer: 'allow' },
        tools: { box_exec: 'allow', await_shell: 'allow', computer_act: 'allow' },
      }),
    });
    expect(res1.status).toBe(200);

    const res2 = await fetch(`${server.url}/local/mobile-rpc/SetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', toolName: 'box_write_file', permission: 'allow' }),
    });
    expect(res2.status).toBe(200);

    const res3 = await fetch(`${server.url}/api/agents.toolPermissions.set`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', connectorId: 'cua-driver', permission: 'allow' }),
    });
    expect(res3.status).toBe(200);

    const stored = server.connectors.getBotToolPermissions('main');
    expect(stored.defaultLevel).toBe('allow');
    expect(stored.connectors.box).toBe('allow');
    expect(stored.connectors['cua-driver']).toBe('allow');
    expect(stored.tools.box_exec).toBe('allow');
    expect(stored.tools.box_write_file).toBe('allow');
  });

  it('clamps member-owned bot tool resolution so it can never exceed admin localToolPermission ceiling', () => {
    // Seed privileged overrides directly (e.g. legacy row or admin-granted before downgrade)
    server.connectors.setBotToolPermissions(memberAgentId, {
      defaultLevel: 'allow',
      connectors: { box: 'allow', computer: 'allow' },
      tools: {
        box_exec: 'allow',
        await_shell: 'allow',
        computer_act: 'allow',
      },
    });
    server.connectors.createAutoApproveRule({
      name: 'Member allow box_exec',
      action: 'allow',
      instruction: '*',
      toolNames: ['box_exec'],
      enabled: true,
      ownerUserId: memberUserId,
    });

    // 1. Host localToolPermission = 'never' -> clamped to 'deny' for member-owned bot
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'never' });
    for (const [toolName, connectorId] of [
      ['box_exec', 'box'],
      ['await_shell', 'box'],
      ['box_write_file', 'box'],
      ['computer_act', 'computer'],
    ] as const) {
      const resolved = server.connectors.resolveToolPermission({
        agentId: memberAgentId,
        userId: memberUserId,
        toolName,
        connectorId,
      });
      expect(resolved.decision, `${toolName} under never`).toBe('deny');
      expect(server.kernel.tools.checkAutoReview(memberAgentId, memberUserId, toolName, {}).blocked).toBe(true);
    }

    // Even if member sets explicit 'ask' on bot_tool_permissions, 'never' still blocks
    server.connectors.setBotToolPermissions(memberAgentId, {
      defaultLevel: 'ask',
      connectors: { box: 'ask', computer: 'ask' },
      tools: { box_exec: 'ask', computer_act: 'ask' },
    });
    expect(
      server.connectors.resolveToolPermission({
        agentId: memberAgentId,
        userId: memberUserId,
        toolName: 'box_exec',
        connectorId: 'box',
      }).decision,
    ).toBe('deny');

    // 2. Host localToolPermission = 'ask' -> legacy 'allow' overrides are clamped to 'ask'
    server.connectors.setBotToolPermissions(memberAgentId, {
      defaultLevel: 'allow',
      connectors: { box: 'allow', computer: 'allow' },
      tools: { box_exec: 'allow', await_shell: 'allow', computer_act: 'allow' },
    });
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'ask' });
    for (const [toolName, connectorId] of [
      ['box_exec', 'box'],
      ['await_shell', 'box'],
      ['computer_act', 'computer'],
    ] as const) {
      const resolved = server.connectors.resolveToolPermission({
        agentId: memberAgentId,
        userId: memberUserId,
        toolName,
        connectorId,
      });
      expect(resolved.decision, `${toolName} under ask`).toBe('ask');
      const review = server.kernel.tools.checkAutoReview(memberAgentId, memberUserId, toolName, {});
      expect(review.required).toBe(true);
      expect(review.blocked).not.toBe(true);
    }

    // 3. Admin-owned bot retains admin override flexibility when localToolPermission = 'never'
    server.db.setHostSettings(adminUserId, 'admin', { localToolPermission: 'never' });
    server.connectors.setBotToolPermissions('main', { defaultLevel: 'ask' });
    expect(
      server.connectors.resolveToolPermission({
        agentId: 'main',
        userId: adminUserId,
        toolName: 'box_exec',
        connectorId: 'box',
      }).decision,
    ).toBe('ask');
  });
});
