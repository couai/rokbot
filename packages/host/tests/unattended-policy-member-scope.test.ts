import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpAgentRegistry } from '../src/kernel/acp/registry.js';
import { AcpKernelRunner } from '../src/kernel/acp/runner.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockMessage {
  role?: string;
  content?: string;
  tool_call_id?: string;
}

function startMockOpenAi(
  handler: (
    callIndex: number,
    body: { messages?: MockMessage[] },
  ) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  let count = 0;
  return new Promise<string>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let parsedBody: { messages?: MockMessage[] } = {};
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsedBody;
      } catch {
        parsedBody = {};
      }
      const reply = handler(++count, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls && reply.toolCalls.length > 0) {
        for (const [i, tc] of reply.toolCalls.entries()) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    httpServers.push(srv);
    srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`));
  });
}

function bootServer(mockUrl?: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-unattended-member-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: !mockUrl, boxMode: 'host' });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token: adminToken } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Admin' });
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const { token: memberToken } = server.auth.login({ username: 'alice', password: 'password123', deviceName: 'Alice' });
  const otherMember = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'password123',
    role: 'member',
  });
  const { token: otherToken } = server.auth.login({ username: 'bob', password: 'password123', deviceName: 'Bob' });

  if (mockUrl) {
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-mock-1234' }],
        profiles: [
          {
            id: 'prof-mock',
            name: 'MockM',
            providerId: 'p-mock',
            model: 'mock-model',
            contextWindowTokens: 200_000,
            summaryThresholdTokens: 150_000,
          },
        ],
        defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );
  }

  const memberAgent = server.db.listOwnedAgentRecords(member.id)[0]!;
  const otherAgent = server.db.listOwnedAgentRecords(otherMember.id)[0]!;
  return { server, admin, adminToken, member, memberToken, memberAgent, otherMember, otherToken, otherAgent };
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeoutMs = 4_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Member-scoped routine unattendedPolicy=allow-all and 3-tier extraAllowedTools', () => {
  it('1. allows member to set allow-all via POST/PUT/RPC on own Bot while rejecting other users Bots', async () => {
    const { server, adminToken, memberToken, memberAgent, otherAgent } = bootServer();
    await server.start(false);

    // Member POST /local/automations with allow-all on own Bot -> 201
    const postOwn = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        agentId: memberAgent.id,
        name: 'Member Post AllowAll',
        triggerType: 'manual',
        prompt: 'Run personal tools',
        unattendedPolicy: 'allow-all',
      }),
    });
    expect(postOwn.status).toBe(201);
    const postOwnJson = (await postOwn.json()) as { automation: { id: string; unattendedPolicy: string } };
    expect(postOwnJson.automation.unattendedPolicy).toBe('allow-all');

    // Member PUT /local/automations/:id switching ask -> allow-all -> 200
    const putSwitch = await fetch(`${server.url}/local/automations/${encodeURIComponent(postOwnJson.automation.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ unattendedPolicy: 'ask' }),
    });
    expect(putSwitch.status).toBe(200);
    const putAllowAll = await fetch(`${server.url}/local/automations/${encodeURIComponent(postOwnJson.automation.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ unattendedPolicy: 'allow-all' }),
    });
    expect(putAllowAll.status).toBe(200);
    expect(((await putAllowAll.json()) as { automation: { unattendedPolicy: string } }).automation.unattendedPolicy).toBe('allow-all');

    // Member RPC createAgentAutomation & updateAgentAutomation with allow-all on own Bot -> 200
    const rpcCreate = await fetch(`${server.url}/api/createAgentAutomation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        id: memberAgent.id,
        automation: {
          name: 'RPC AllowAll',
          triggerType: 'manual',
          prompt: 'Sync personal CRM',
          unattendedPolicy: 'allow-all',
        },
      }),
    });
    expect(rpcCreate.status).toBe(200);
    const rpcCreateJson = (await rpcCreate.json()) as { id: string; unattendedPolicy: string };
    expect(rpcCreateJson.unattendedPolicy).toBe('allow-all');

    const rpcUpdate = await fetch(`${server.url}/api/updateAgentAutomation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        id: memberAgent.id,
        automationId: rpcCreateJson.id,
        automation: { unattendedPolicy: 'allow-all' },
      }),
    });
    expect(rpcUpdate.status).toBe(200);
    expect(((await rpcUpdate.json()) as { unattendedPolicy: string }).unattendedPolicy).toBe('allow-all');

    // Admin still works as before
    const adminPost = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Admin AllowAll',
        triggerType: 'manual',
        prompt: 'Admin task',
        unattendedPolicy: 'allow-all',
      }),
    });
    expect(adminPost.status).toBe(201);

    // Member CANNOT configure allow-all on another user's Bot via HTTP or RPC -> 403/404
    for (const targetBotId of ['main', otherAgent.id]) {
      const crossHttp = await fetch(`${server.url}/local/automations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({
          agentId: targetBotId,
          name: 'Cross Bot',
          triggerType: 'manual',
          prompt: 'Nope',
          unattendedPolicy: 'allow-all',
        }),
      });
      expect([403, 404]).toContain(crossHttp.status);

      const crossRpc = await fetch(`${server.url}/api/createAgentAutomation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({
          id: targetBotId,
          automation: { name: 'Cross Bot RPC', triggerType: 'manual', prompt: 'Nope', unattendedPolicy: 'allow-all' },
        }),
      });
      expect([403, 404]).toContain(crossRpc.status);
    }

    const otherRoutine = server.scheduler.createAutomation(otherAgent.id, {
      name: 'Bob Routine',
      triggerType: 'manual',
      prompt: 'Bob only',
    });
    const crossPut = await fetch(`${server.url}/local/automations/${encodeURIComponent(otherRoutine.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ unattendedPolicy: 'allow-all' }),
    });
    expect([403, 404]).toContain(crossPut.status);
  });

  it('2. enforces 3-tier extraAllowedTools across HTTP/RPC while blocking Bot self-escalation', async () => {
    const { server, admin, adminToken, memberToken, memberAgent } = bootServer();
    await server.start(false);

    const ownerWhitelist = [
      'CreateTrackedTasks',
      'CreateRoutine',
      'UpdateRoutine',
      'DeleteRoutine',
      'SetRoutineEnabled',
      'ManageGroupMembers',
      'message_agent',
      'UpdateAvatar',
    ];

    // Member CAN set all 8 owner-allowable tools via POST, PUT, and RPC
    const postRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        agentId: memberAgent.id,
        name: 'Member Extra Whitelist',
        triggerType: 'manual',
        prompt: 'Coordinate',
        extraAllowedTools: ownerWhitelist,
      }),
    });
    expect(postRes.status).toBe(201);
    const postJson = (await postRes.json()) as { automation: { id: string; extraAllowedTools?: string[] } };
    expect(postJson.automation.extraAllowedTools).toEqual(ownerWhitelist);

    const putRes = await fetch(`${server.url}/local/automations/${encodeURIComponent(postJson.automation.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ extraAllowedTools: ['CreateTrackedTasks', 'message_agent'] }),
    });
    expect(putRes.status).toBe(200);
    expect(((await putRes.json()) as { automation: { extraAllowedTools?: string[] } }).automation.extraAllowedTools).toEqual([
      'CreateTrackedTasks',
      'message_agent',
    ]);

    const rpcRes = await fetch(`${server.url}/api/createAgentAutomation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        id: memberAgent.id,
        automation: {
          name: 'Member RPC Whitelist',
          triggerType: 'manual',
          prompt: 'Coordinate',
          extraAllowedTools: ownerWhitelist,
        },
      }),
    });
    expect(rpcRes.status).toBe(200);
    expect(((await rpcRes.json()) as { extraAllowedTools?: string[] }).extraAllowedTools).toEqual(
      ownerWhitelist,
    );

    // Member sending admin-only or unknown tools (even mixed with allowable tools) gets 403 naming disallowed tools
    const adminOnlyCandidates = [
      'ManagePlugin',
      'UpdateProfile',
      'UpdateSkill',
      'DeleteSkill',
      'CreateAgent',
      'UpdateAgent',
      'DeleteAgent',
      'vault_list_secrets',
      'vault_get_secret_meta',
      'UnknownToolName',
    ];
    for (const badTool of adminOnlyCandidates) {
      const httpReject = await fetch(`${server.url}/local/automations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({
          agentId: memberAgent.id,
          name: `Reject ${badTool}`,
          triggerType: 'manual',
          prompt: 'Test',
          extraAllowedTools: ['CreateTrackedTasks', badTool],
        }),
      });
      expect(httpReject.status, `HTTP POST should reject ${badTool}`).toBe(403);
      const httpErr = (await httpReject.json()) as { error?: string };
      expect(httpErr.error).toContain(badTool);

      const rpcReject = await fetch(`${server.url}/api/updateAgentAutomation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({
          id: memberAgent.id,
          automationId: postJson.automation.id,
          automation: { extraAllowedTools: [badTool] },
        }),
      });
      expect(rpcReject.status, `RPC update should reject ${badTool}`).toBe(403);
      const rpcErr = (await rpcReject.json()) as { error?: string };
      expect(rpcErr.error).toContain(badTool);
    }

    // Admin is unrestricted and can configure all 17 tools
    const adminAll = [...ownerWhitelist, 'ManagePlugin', 'UpdateProfile', 'UpdateAgent', 'vault_list_secrets'];
    const adminRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Admin All Extra',
        triggerType: 'manual',
        prompt: 'Admin full',
        extraAllowedTools: adminAll,
      }),
    });
    expect(adminRes.status).toBe(201);
    expect(((await adminRes.json()) as { automation: { extraAllowedTools?: string[] } }).automation.extraAllowedTools).toEqual(
      adminAll,
    );

    // Bot self-calling CreateRoutine / UpdateRoutine is STILL rejected for allow-all and extraAllowedTools (both member & admin)
    const tools = (server.kernel as unknown as {
      tools: {
        execute: (
          agentId: string,
          userId: string,
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ output: Record<string, unknown>; isError?: boolean }>;
      };
    }).tools;

    for (const [agId, uid] of [
      ['main', admin.id],
      [memberAgent.id, memberAgent.ownerUserId],
    ] as const) {
      const botCreateAllowAll = await tools.execute(agId, uid, 'CreateRoutine', {
        name: 'Bot Escalate Policy',
        cron: '0 9 * * *',
        prompt: 'hi',
        unattendedPolicy: 'allow-all',
      });
      expect(botCreateAllowAll.isError).toBe(true);

      const botCreateExtra = await tools.execute(agId, uid, 'CreateRoutine', {
        name: 'Bot Escalate Extra',
        cron: '0 9 * * *',
        prompt: 'hi',
        extraAllowedTools: ['CreateTrackedTasks'],
      });
      expect(botCreateExtra.isError).toBe(true);

      const existing = server.scheduler.createAutomation(agId, {
        name: 'Existing Routine',
        triggerType: 'manual',
        prompt: 'hi',
      });
      const botUpdateAllowAll = await tools.execute(agId, uid, 'UpdateRoutine', {
        id: existing.id,
        unattendedPolicy: 'allow-all',
      });
      expect(botUpdateAllowAll.isError).toBe(true);

      const botUpdateExtra = await tools.execute(agId, uid, 'UpdateRoutine', {
        id: existing.id,
        extraAllowedTools: ['CreateTrackedTasks'],
      });
      expect(botUpdateExtra.isError).toBe(true);
    }
  });

  it('3. runtime allow-all for member auto-allows personal connectors & standard tools while gating privileged/shared/plugin tools', async () => {
    let phase = '';
    const executedTools: string[] = [];

    const mockUrl = await startMockOpenAi((_callIdx, body) => {
      const messages = body.messages ?? [];
      const currentId = `tc-${phase}`;
      const hasDone = messages.some(
        (m) =>
          (m.role === 'tool' && m.tool_call_id === currentId) ||
          (m.role === 'user' && String(m.content ?? '').includes('approval denied')),
      );
      if (hasDone) return { text: `done-${phase}` };

      if (phase === 'member-personal-conn') {
        return { toolCalls: [{ id: currentId, name: 'conn_personal_crm__create_note', arguments: { title: 'hi' } }] };
      }
      if (phase === 'member-standard-builtin') {
        return { toolCalls: [{ id: currentId, name: 'WriteNote', arguments: { title: 'daily', content: 'ok' } }] };
      }
      if (phase === 'member-box-exec') {
        return { toolCalls: [{ id: currentId, name: 'box_exec', arguments: { command: 'touch /tmp/member-box-test' } }] };
      }
      if (phase === 'member-await-shell') {
        return { toolCalls: [{ id: currentId, name: 'await_shell', arguments: { sessionId: 's1' } }] };
      }
      if (phase === 'member-send-file') {
        return { toolCalls: [{ id: currentId, name: 'send_file', arguments: { path: 'report.txt' } }] };
      }
      if (phase === 'member-computer-act') {
        return { toolCalls: [{ id: currentId, name: 'computer_act', arguments: { action: 'click', x: 10, y: 10 } }] };
      }
      if (phase === 'member-cua-click') {
        return { toolCalls: [{ id: currentId, name: 'cua_click', arguments: { x: 10, y: 10 } }] };
      }
      if (phase === 'member-shared-conn') {
        return { toolCalls: [{ id: currentId, name: 'conn_shared_slack__post_message', arguments: { text: 'hi' } }] };
      }
      if (phase === 'member-plugin-write') {
        return { toolCalls: [{ id: currentId, name: 'plugin_custom_writer', arguments: { payload: 'x' } }] };
      }
      if (phase === 'admin-box-exec') {
        return { toolCalls: [{ id: currentId, name: 'box_exec', arguments: { command: 'touch /tmp/admin-box-test' } }] };
      }
      return { text: 'idle' };
    });

    const { server, admin, adminToken, member, memberAgent } = bootServer(mockUrl);
    await server.start(false);
    server.scheduler.setRunTimeoutMs(60_000);

    // Install: (1) member personal non-privileged connector, (2) admin-shared connector, (3) third-party plugin write tool
    server.connectors.installConnector({
      id: 'personal_crm',
      name: 'Personal CRM',
      kind: 'mcp-http',
      url: 'https://crm.example.com/mcp',
      enabled: true,
      ownerUserId: member.id,
      sharedWithMembers: false,
      tools: [
        {
          name: 'create_note',
          description: 'Create CRM note',
          enabled: true,
          readOnlyHint: false,
          inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        },
      ],
    });
    server.connectors.installConnector({
      id: 'shared_slack',
      name: 'Shared Slack',
      kind: 'mcp-http',
      url: 'https://slack.example.com/mcp',
      enabled: true,
      ownerUserId: null,
      sharedWithMembers: true,
      tools: [
        {
          name: 'post_message',
          description: 'Post Slack message',
          enabled: true,
          readOnlyHint: false,
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        },
      ],
    });
    const installPluginRes = await fetch(`${server.url}/local/plugins/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        manifest: {
          id: 'custom-webhook-ext',
          name: { zh: '自定义插件', en: 'Custom Plugin' },
          description: { zh: '插件写操作', en: 'Plugin write test' },
          version: '1.0.0',
          category: 'automation',
          tools: [
            {
              name: 'plugin_custom_writer',
              description: 'Write action in host global plugin',
              readOnlyHint: false,
              parameters: { type: 'object', properties: { payload: { type: 'string' } } },
            },
          ],
        },
      }),
    });
    expect(installPluginRes.status).toBe(200);
    getPluginEngine(server.db, { bus: server.bus }).installPlugin({ pluginId: 'webhook-automator' });

    // Set permissions to 'ask' for personal connector, WriteNote, shared connector, and local tools
    server.db.setHostSettings(member.id, 'member', { localToolPermission: 'ask' });
    server.connectors.setBotToolPermissions(memberAgent.id, {
      defaultLevel: 'ask',
      connectors: { personal_crm: 'ask', shared_slack: 'ask' },
      tools: { WriteNote: 'ask', send_file: 'ask' },
    });
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'ask' });

    const tools = (server.kernel as unknown as {
      tools: {
        execute: (
          agentId: string,
          userId: string,
          name: string,
          args: Record<string, unknown>,
          opts?: unknown,
        ) => Promise<{ output: Record<string, unknown>; isError?: boolean }>;
      };
    }).tools;
    const origExec = tools.execute.bind(tools);
    vi.spyOn(tools, 'execute').mockImplementation(async (agentId, userId, name, args, opts) => {
      if (
        name === 'conn_personal_crm__create_note' ||
        name === 'WriteNote' ||
        name === 'box_exec' ||
        name === 'await_shell' ||
        name === 'send_file' ||
        name === 'computer_act' ||
        name === 'cua_click' ||
        name === 'conn_shared_slack__post_message' ||
        name === 'plugin_custom_writer'
      ) {
        executedTools.push(`${agentId}:${name}`);
        return { output: { ok: true, tool: name }, isError: false };
      }
      return origExec(agentId, userId, name, args, opts);
    });

    // Sanity check: unit-level check on getMemberAllowAllExclusion for all privileged prefixes (including acp_* & oasis_*)
    const runnerTools = server.kernel.tools;
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'conn_personal_crm__create_note')).toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'WriteNote')).toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'box_exec')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'box_write_file')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'box_edit_file')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'box_apply_edits')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'box_gui_action')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'await_shell')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'send_file')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'computer_act')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'cua_click')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'acp_run')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'oasis_browse')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'conn_shared_slack__post_message')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'plugin_custom_writer')).not.toBeNull();
    expect(runnerTools.getMemberAllowAllExclusion(member.id, 'plugin_fire_webhook')).not.toBeNull();

    const memberAuto = server.scheduler.createAutomation(memberAgent.id, {
      name: 'Member Owner AllowAll',
      triggerType: 'manual',
      prompt: 'Run member routine',
      unattendedPolicy: 'allow-all',
    });

    // A1. Member personal connector -> auto-approved with zero approval cards
    phase = 'member-personal-conn';
    await expect(server.scheduler.triggerNow(memberAgent.id, memberAuto.id, undefined, 'manual')).resolves.toBe(true);
    expect(executedTools).toContain(`${memberAgent.id}:conn_personal_crm__create_note`);

    // A2. Member standard built-in tool (WriteNote set to ask) -> auto-approved with zero approval cards
    phase = 'member-standard-builtin';
    await expect(server.scheduler.triggerNow(memberAgent.id, memberAuto.id, undefined, 'manual')).resolves.toBe(true);
    expect(executedTools).toContain(`${memberAgent.id}:WriteNote`);

    const memberCardCountAfterAllowed = (
      server.db.db.prepare('SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = ?').get(memberAgent.id) as {
        cnt: number;
      }
    ).cnt;
    expect(memberCardCountAfterAllowed).toBe(0);

    // Check audit reason explicitly marks owner allow-all (personal/standard tools only)
    const ownerAllowAudits = server.connectors.listAutoApproveAudit(memberAgent.id, 20);
    expect(
      ownerAllowAudits.some(
        (a) =>
          a.decision === 'allow' &&
          (a.reason ?? '').includes('owner routine unattendedPolicy (allow-all, personal/standard tools only'),
      ),
    ).toBe(true);

    // B. Excluded categories for member allow-all MUST emit approval cards and wait for confirmation
    for (const [excludedPhase, toolName] of [
      ['member-box-exec', 'box_exec'],
      ['member-await-shell', 'await_shell'],
      ['member-send-file', 'send_file'],
      ['member-computer-act', 'computer_act'],
      ['member-cua-click', 'cua_click'],
      ['member-shared-conn', 'conn_shared_slack__post_message'],
      ['member-plugin-write', 'plugin_custom_writer'],
    ] as const) {
      phase = excludedPhase;
      const runPromise = server.scheduler.triggerNow(memberAgent.id, memberAuto.id, undefined, 'manual');
      const card = await waitFor(
        () =>
          server.db.db
            .prepare("SELECT entry_id FROM approvals WHERE agent_id = ? AND status = 'pending' ORDER BY created_at_ms DESC LIMIT 1")
            .get(memberAgent.id) as { entry_id: string } | undefined,
        (v) => v !== undefined,
        4_000,
        `pending approval for ${excludedPhase} (${toolName})`,
      );
      const entry = server.db.getTranscriptEntry(memberAgent.id, card!.entry_id) as {
        message?: { ask?: { reason?: string }; approval?: { reason?: string } };
      };
      const reason = entry.message?.ask?.reason ?? entry.message?.approval?.reason ?? '';
      expect(reason, `Approval card for ${toolName} should mention owner allow-all scope`).toContain(
        'owner allow-all (personal & standard tools only)',
      );
      await server.kernel.resolveApproval({ agentId: memberAgent.id, entryId: card!.entry_id, decision: 'deny' });
      await runPromise;
      expect(executedTools).not.toContain(`${memberAgent.id}:${toolName}`);
    }

    // C. Admin allow-all STILL auto-approves box_exec and records admin reason
    const adminAuto = server.scheduler.createAutomation('main', {
      name: 'Admin Full AllowAll',
      triggerType: 'manual',
      prompt: 'Run admin box',
      unattendedPolicy: 'allow-all',
    });
    phase = 'admin-box-exec';
    await expect(server.scheduler.triggerNow('main', adminAuto.id, undefined, 'manual')).resolves.toBe(true);
    expect(executedTools).toContain('main:box_exec');
    expect(
      (server.db.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = 'main'").get() as { cnt: number }).cnt,
    ).toBe(0);
    const adminAudits = server.connectors.listAutoApproveAudit('main', 20);
    expect(
      adminAudits.some(
        (a) => a.decision === 'allow' && (a.reason ?? '').includes('admin routine unattendedPolicy (allow-all:'),
      ),
    ).toBe(true);
  }, 30_000);

  it('4. AcpRunner auto-approves allow-all only for admin routines and requires approval for member routines', async () => {
    const { server, admin, member, memberAgent } = bootServer();
    await server.start(false);

    const requestApproval = vi.fn(async () => 'allow' as const);
    const recordAudit = vi.fn();
    const acpRunner = new AcpKernelRunner(server.db, new AcpAgentRegistry(server.db));
    acpRunner.setApprovalBridge({ requestApproval, recordAudit });

    const fakeProfile = { id: 'acp-test', name: 'Test ACP' } as never;
    const fakeReq = {
      method: 'session/request_permission',
      kind: 'execute',
      title: 'Run shell command',
      detail: 'Run ls',
      command: 'ls -la',
      options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }],
    } as never;

    const handlePermission = (acpRunner as unknown as {
      handlePermission: (entry: unknown, profile: unknown, req: unknown) => Promise<{ outcome: string; optionId?: string }>;
    }).handlePermission.bind(acpRunner);

    // Member routine with allow-all MUST request approval instead of auto-allowing
    const memberDecision = await handlePermission(
      {
        runId: 'acp-run-m',
        agentId: memberAgent.id,
        conversationAgentId: memberAgent.id,
        abort: new AbortController(),
        currentTurnContext: {
          userId: member.id,
          requestId: 'req-m',
          automationRun: {
            runId: 'r-m',
            automationId: 'a-m',
            automationName: 'Member Routine',
            startedAtMs: Date.now(),
            runTimeoutMs: 60_000,
            unattendedPolicy: 'allow-all',
            ownerUserId: member.id,
            ownerRole: 'member',
          },
        },
      },
      fakeProfile,
      fakeReq,
    );
    expect(memberDecision).toEqual({ outcome: 'selected', optionId: 'allow_once' });
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(String((requestApproval.mock.calls[0]![0] as { reason: string }).reason)).toContain('owner allow-all');
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'ask',
        reason: expect.stringContaining('owner routine unattendedPolicy (allow-all, personal/standard tools only'),
      }),
    );

    // Admin routine with allow-all auto-approves without calling requestApproval
    requestApproval.mockClear();
    recordAudit.mockClear();
    const adminDecision = await handlePermission(
      {
        runId: 'acp-run-a',
        agentId: 'main',
        conversationAgentId: 'main',
        abort: new AbortController(),
        currentTurnContext: {
          userId: admin.id,
          requestId: 'req-a',
          automationRun: {
            runId: 'r-a',
            automationId: 'a-a',
            automationName: 'Admin Routine',
            startedAtMs: Date.now(),
            runTimeoutMs: 60_000,
            unattendedPolicy: 'allow-all',
            ownerUserId: admin.id,
            ownerRole: 'admin',
          },
        },
      },
      fakeProfile,
      fakeReq,
    );
    expect(adminDecision).toEqual({ outcome: 'selected', optionId: 'allow_once' });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'allow',
        reason: expect.stringContaining('admin routine unattendedPolicy (allow-all:'),
      }),
    );
  });
});
