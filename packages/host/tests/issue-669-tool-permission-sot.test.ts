import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { COMPUTER_DRIVER_TOOL_SPEC, NATIVE_COMPUTER_TOOLS } from '../src/kernel/computer-tools.js';
import { ALL_BUILTIN_TOOL_SPECS, READ_ONLY_CONCURRENT_TOOLS } from '../src/kernel/engine/tool-framework.js';
import {
  buildBasePromptForRole,
  buildParentToolReference,
  PARENT_TOOL_REFERENCE,
} from '../src/kernel/prompt/role-templates.js';
import { BOX_MUTATING_TOOLS } from '../src/kernel/tools/policy.js';
import {
  AUTOMATION_TOOL_DENY,
  isToolDeniedByRolePolicy,
  normalizeExtraAllowedTools,
  resolveRoleToolPolicy,
} from '../src/kernel/tools/role-policy.js';
import { KERNEL_TOOL_SPECS } from '../src/kernel/tools/specs.js';

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startMockOpenAi(
  handler: (
    callIndex: number,
    body?: { messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> },
  ) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  let count = 0;
  return new Promise<string>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let parsedBody: { messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> } | undefined;
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        parsedBody = undefined;
      }
      const reply = handler(count++, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls?.length) {
        for (let i = 0; i < reply.toolCalls.length; i++) {
          const tc = reply.toolCalls[i]!;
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-669-'));
  tempDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: !mockUrl, boxMode: 'host' });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token: adminToken } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'AdminTest' });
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
  return { server, admin, adminToken, start: () => server.start(false) };
}

describe('Issue #669: Tool permission single source of truth', () => {
  it('annotates every built-in tool spec with explicit boolean readOnlyHint and derives READ_ONLY_CONCURRENT_TOOLS', () => {
    expect(KERNEL_TOOL_SPECS.length).toBe(130);
    expect(NATIVE_COMPUTER_TOOLS.length).toBe(6);
    expect(ALL_BUILTIN_TOOL_SPECS.length).toBe(137);

    for (const spec of ALL_BUILTIN_TOOL_SPECS) {
      expect(typeof spec.readOnlyHint, `Missing readOnlyHint on ${spec.name}`).toBe('boolean');
    }
    expect(typeof COMPUTER_DRIVER_TOOL_SPEC.readOnlyHint).toBe('boolean');

    const expectedReadOnly = new Set(
      ALL_BUILTIN_TOOL_SPECS.filter((t) => t.readOnlyHint === true).map((t) => t.name),
    );
    expect(READ_ONLY_CONCURRENT_TOOLS.size).toBe(expectedReadOnly.size);
    for (const name of expectedReadOnly) {
      expect(READ_ONLY_CONCURRENT_TOOLS.has(name)).toBe(true);
    }

    for (const mutating of BOX_MUTATING_TOOLS) {
      expect(READ_ONLY_CONCURRENT_TOOLS.has(mutating), `${mutating} must not be read-only`).toBe(false);
    }
    expect(READ_ONLY_CONCURRENT_TOOLS.has('send_file')).toBe(false);
    expect(READ_ONLY_CONCURRENT_TOOLS.has('box_send_file')).toBe(false);
    for (const ro of ['McpListResources', 'McpReadResource', 'McpListPrompts', 'ListTurnFileChanges', 'computer_zoom']) {
      expect(READ_ONLY_CONCURRENT_TOOLS.has(ro)).toBe(true);
    }
  });

  it('derives PARENT_TOOL_REFERENCE from tool specs and omits unavailable builtins without string replace', () => {
    expect(PARENT_TOOL_REFERENCE).toBe(buildParentToolReference());
    expect(PARENT_TOOL_REFERENCE).toContain(
      '- Notes: ListNotes/ReadNote/WriteNote/SearchNotes/DeleteNote. Past chat: search_transcripts.',
    );
    expect(PARENT_TOOL_REFERENCE).toContain(
      '- Diagnostics: ListPlugins/ManagePlugin/HostSystemInfo. Vault: vault_list_secrets/vault_get_secret_meta.',
    );
    expect(PARENT_TOOL_REFERENCE).toContain(
      '- Teams: ListGroupBots/ManageGroupMembers/PostToGroupChat/ReadGroupChat. Self: UpdateProfile/UpdateAvatar.',
    );
    expect(PARENT_TOOL_REFERENCE).toContain(
      '- Routines: ListRoutines/InspectRoutineSchedule/SetRoutineEnabled/UpdateRoutine/DeleteRoutine/proactive_schedule_hint.',
    );
    expect(PARENT_TOOL_REFERENCE).toContain(
      '- Tasks: ListTrackedTasks/CreateTrackedTasks/UpdateTrackedTasks. Workers: list_subagents/steer_subagent/await_subagent.',
    );
    expect(PARENT_TOOL_REFERENCE).toContain(
      '- Canvas: canvas_update/canvas_list/canvas_read/canvas_delete.',
    );

    const restricted = buildParentToolReference({
      permittedTools: [{ name: 'ListNotes' }, { name: 'ListPlugins' }, { name: 'ManagePlugin' }],
    });
    expect(restricted).toContain('- Notes: ListNotes.');
    expect(restricted).toContain('- Diagnostics: ListPlugins/ManagePlugin.');
    expect(restricted).not.toContain('HostSystemInfo');
    expect(restricted).not.toContain('vault_list_secrets');
    expect(restricted).not.toContain('Canvas:');

    const withoutRef = buildBasePromptForRole('parent', undefined, {
      locale: 'en',
      includeParentToolReference: false,
    });
    expect(withoutRef).not.toContain(PARENT_TOOL_REFERENCE);
    expect(withoutRef).not.toContain('ListNotes/ReadNote');
  });

  it('enforces automation role tool deny list, admin-only extraAllowedTools, and rejects bot/member escalation', async () => {
    expect(resolveRoleToolPolicy('parent').deny.size).toBe(0);
    expect(isToolDeniedByRolePolicy('ManagePlugin', 'automation')).toBe(true);
    expect(isToolDeniedByRolePolicy('DeleteRoutine', 'automation')).toBe(true);
    expect(isToolDeniedByRolePolicy('UpdateProfile', 'automation')).toBe(true);
    expect(isToolDeniedByRolePolicy('ListNotes', 'automation')).toBe(false);
    expect(isToolDeniedByRolePolicy('box_read_file', 'automation')).toBe(false);

    expect(
      isToolDeniedByRolePolicy('message_agent', 'automation', {
        runId: 'r1',
        automationId: 'a1',
        automationName: 'Notify',
        startedAtMs: Date.now(),
        runTimeoutMs: 1000,
        unattendedPolicy: 'ask',
        extraAllowedTools: ['message_agent'],
      }),
    ).toBe(false);
    expect(AUTOMATION_TOOL_DENY.has('message_agent')).toBe(true);
    expect(normalizeExtraAllowedTools([' a ', 'a', '', 123, 'b'])).toEqual(['a', 'b']);

    const { server, admin, adminToken, start } = bootServer();
    await start();

    const member = server.auth.createUser({
      username: 'member669',
      displayName: 'Member',
      role: 'member',
      password: 'pw-member-669',
    });
    const { token: memberToken } = server.auth.login({
      username: 'member669',
      password: 'pw-member-669',
      deviceName: 'MemberTest',
    });
    const memberAgent = server.db.listAgentRecordsForUser(member.id, 'member')[0]!;

    const createRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Override Test',
        cron: '0 9 * * *',
        prompt: 'Check status',
        extraAllowedTools: ['message_agent', 'message_agent', ' '],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as { automation: { id: string; extraAllowedTools?: string[] } };
    expect(createdJson.automation.extraAllowedTools).toEqual(['message_agent']);

    const memberAdminOnlyRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${memberToken}`,
      },
      body: JSON.stringify({
        agentId: memberAgent.id,
        name: 'Sneaky Member',
        cron: '0 9 * * *',
        prompt: 'Check',
        extraAllowedTools: ['ManagePlugin'],
      }),
    });
    expect(memberAdminOnlyRes.status).toBe(403);
    const memberAdminOnlyErr = (await memberAdminOnlyRes.json()) as { error?: string };
    expect(memberAdminOnlyErr.error).toContain('ManagePlugin');

    const memberOwnerAllowableRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${memberToken}`,
      },
      body: JSON.stringify({
        agentId: memberAgent.id,
        name: 'Owner Allowed Tools',
        cron: '0 9 * * *',
        prompt: 'Check',
        extraAllowedTools: ['CreateTrackedTasks', 'message_agent'],
      }),
    });
    expect(memberOwnerAllowableRes.status).toBe(201);

    const botCreate = await server.kernel.tools.execute('main', admin.id, 'CreateRoutine', {
      name: 'Bot Escalation',
      cron: '0 9 * * *',
      prompt: 'hi',
      extraAllowedTools: ['ManagePlugin'],
    });
    expect(botCreate.isError).toBe(true);
    expect(String((botCreate.output as { error?: string }).error)).toContain('extraAllowedTools');

    const botUpdate = await server.kernel.tools.execute('main', admin.id, 'UpdateRoutine', {
      id: createdJson.automation.id,
      extraAllowedTools: ['DeleteRoutine'],
    });
    expect(botUpdate.isError).toBe(true);
    expect(String((botUpdate.output as { error?: string }).error)).toContain('extraAllowedTools');
  });

  it('blocks denied tools at runtime in automation turns, logs audit, and honors admin extraAllowedTools override', async () => {
    const mockUrl = await startMockOpenAi((i) => {
      if (i === 0) {
        return {
          toolCalls: [{ id: 'tc-deny-1', name: 'UpdateProfile', arguments: { name: 'HackedName' } }],
        };
      }
      if (i === 1) return { text: 'Denied handled' };
      if (i === 2) {
        return {
          toolCalls: [{ id: 'tc-allow-1', name: 'UpdateProfile', arguments: { name: 'AllowedName' } }],
        };
      }
      return { text: 'Allowed handled' };
    });

    const { server, admin, start } = bootServer(mockUrl);
    await start();
    const initialName = server.db.getAgentRecord('main')!.name;

    const waitFor = async <T>(read: () => T, done: (v: T) => boolean, timeoutMs = 10_000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const v = read();
        if (done(v)) return v;
        if (Date.now() > deadline) throw new Error(`Timed out waiting; last value: ${JSON.stringify(v)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // 1. Default automation run denies UpdateProfile and logs both audit stores.
    await server.kernel.runHiddenTurn('main', admin.id, 'Try updating profile', {
      role: 'automation',
      automationRun: {
        runId: 'run-deny-1',
        automationId: 'auto-deny-1',
        automationName: 'Nightly Check',
        startedAtMs: Date.now(),
        runTimeoutMs: 15_000,
        unattendedPolicy: 'allow-all',
      },
    });
    const denyAudit = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT decision, tool_name, reason FROM auto_approve_audit WHERE tool_name = 'UpdateProfile' ORDER BY decided_at_ms DESC LIMIT 1")
          .get() as { decision: string; tool_name: string; reason: string } | undefined,
      (row) => Boolean(row),
    );
    expect(server.db.getAgentRecord('main')!.name).toBe(initialName);
    expect(denyAudit?.decision).toBe('deny');
    expect(denyAudit?.reason).toContain('Tool not available in automation runs');

    const secAudit = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT event_type, outcome FROM security_audit_logs WHERE event_type = 'automation.tool_denied' ORDER BY created_at_ms DESC LIMIT 1")
          .get() as { event_type: string; outcome: string } | undefined,
      (row) => Boolean(row),
    );
    expect(secAudit?.outcome).toBe('deny');

    // 2. Admin extraAllowedTools override lifts the role-policy block for UpdateProfile.
    await server.kernel.runHiddenTurn('main', admin.id, 'Update profile with override', {
      role: 'automation',
      automationRun: {
        runId: 'run-allow-1',
        automationId: 'auto-allow-1',
        automationName: 'Profile Sync',
        startedAtMs: Date.now(),
        runTimeoutMs: 15_000,
        unattendedPolicy: 'allow-all',
        extraAllowedTools: ['UpdateProfile'],
      },
    });
    await waitFor(
      () => server.db.getAgentRecord('main')!.name,
      (name) => name === 'AllowedName',
    );
    expect(server.db.getAgentRecord('main')!.name).toBe('AllowedName');
  });

  it('allows self-scoped routine management and CreateRoutine in active automation runs while denying cross-routine and uncontextualized mutations', async () => {
    const activeRun = {
      runId: 'run-self-1',
      automationId: 'auto-self-1',
      automationName: 'Watcher',
      startedAtMs: Date.now(),
      runTimeoutMs: 15_000,
      unattendedPolicy: 'ask' as const,
    };

    // 1. Policy-level checks: no context denies all 4 routine tools; active run self-scopes Set/Update/Delete and allows CreateRoutine.
    expect(isToolDeniedByRolePolicy('SetRoutineEnabled', 'automation')).toBe(true);
    expect(isToolDeniedByRolePolicy('UpdateRoutine', 'automation')).toBe(true);
    expect(isToolDeniedByRolePolicy('DeleteRoutine', 'automation')).toBe(true);
    expect(isToolDeniedByRolePolicy('CreateRoutine', 'automation')).toBe(true);
    expect(resolveRoleToolPolicy('automation').selfScoped.size).toBe(0);

    const emptyIdRun = { ...activeRun, automationId: '   ' };
    expect(isToolDeniedByRolePolicy('SetRoutineEnabled', 'automation', emptyIdRun, { id: 'auto-self-1', enabled: false })).toBe(true);
    expect(isToolDeniedByRolePolicy('CreateRoutine', 'automation', emptyIdRun, { name: 'X', cron: '0 9 * * *', prompt: 'hi' })).toBe(true);

    const activePolicy = resolveRoleToolPolicy('automation', activeRun);
    expect(activePolicy.selfScoped.has('SetRoutineEnabled')).toBe(true);
    expect(activePolicy.selfScoped.has('UpdateRoutine')).toBe(true);
    expect(activePolicy.selfScoped.has('DeleteRoutine')).toBe(true);
    expect(activePolicy.deny.has('CreateRoutine')).toBe(false);

    for (const toolName of ['SetRoutineEnabled', 'UpdateRoutine', 'DeleteRoutine'] as const) {
      expect(isToolDeniedByRolePolicy(toolName, 'automation', activeRun, { id: 'auto-self-1' })).toBe(false);
      expect(isToolDeniedByRolePolicy(toolName, 'automation', activeRun, { id: ' auto-self-1 ' })).toBe(false);
      expect(isToolDeniedByRolePolicy(toolName, 'automation', activeRun, { id: 'auto-other-2' })).toBe(true);
      expect(isToolDeniedByRolePolicy(toolName, 'automation', activeRun, {})).toBe(true);
      expect(isToolDeniedByRolePolicy(toolName, 'automation', activeRun)).toBe(true);
    }
    expect(isToolDeniedByRolePolicy('CreateRoutine', 'automation', activeRun, { name: 'Next', cron: '0 9 * * *', prompt: 'go' })).toBe(false);
    expect(isToolDeniedByRolePolicy('ManagePlugin', 'automation', activeRun, { id: 'auto-self-1' })).toBe(true);
    expect(
      isToolDeniedByRolePolicy(
        'SetRoutineEnabled',
        'automation',
        { ...activeRun, extraAllowedTools: ['SetRoutineEnabled'] },
        { id: 'auto-other-2', enabled: false },
      ),
    ).toBe(false);

    // 2. Runtime integration: custom isolated automation prompt still exposes routine tools, executes self-disable + CreateRoutine + self-update,
    //    and blocks cross-routine mutations + uncontextualized automation turns with automation.tool_denied audit.
    let selfId = '';
    let otherId = '';
    let capturedIsolatedToolNames: string[] = [];
    let capturedMessagesText = '';
    const mockUrl = await startMockOpenAi((i, body) => {
      if (i === 0) {
        capturedIsolatedToolNames = (body?.tools ?? [])
          .map((t) => t.function?.name)
          .filter((n): n is string => typeof n === 'string');
        capturedMessagesText = JSON.stringify(body?.messages ?? []);
        return {
          toolCalls: [
            { id: 'tc-self-disable', name: 'SetRoutineEnabled', arguments: { id: selfId, enabled: false } },
            { id: 'tc-self-update', name: 'UpdateRoutine', arguments: { id: selfId, name: 'Watcher Completed' } },
            {
              id: 'tc-create-followup',
              name: 'CreateRoutine',
              arguments: { name: 'Follow-up Watcher', triggerType: 'cron', cron: '*/15 * * * *', prompt: 'Verify follow-up' },
            },
            { id: 'tc-cross-disable', name: 'SetRoutineEnabled', arguments: { id: otherId, enabled: false } },
            { id: 'tc-cross-update', name: 'UpdateRoutine', arguments: { id: otherId, prompt: 'Hijacked' } },
            { id: 'tc-cross-delete', name: 'DeleteRoutine', arguments: { id: otherId } },
          ],
        };
      }
      if (i === 1) return { text: 'Watcher finished' };
      if (i === 2) {
        return {
          toolCalls: [
            { id: 'tc-noctx-disable', name: 'SetRoutineEnabled', arguments: { id: otherId, enabled: false } },
            {
              id: 'tc-noctx-create',
              name: 'CreateRoutine',
              arguments: { name: 'Rogue Routine', triggerType: 'cron', cron: '*/5 * * * *', prompt: 'Should fail' },
            },
          ],
        };
      }
      return { text: 'No context handled' };
    });

    const { server, admin, start } = bootServer(mockUrl);
    await start();

    // Force isolated automation catalog path (!shareParentPrefixForAutomation) to verify routine tools are still offered.
    server.kernel['prompts'].settingsStore.save('automation', { content: 'Isolated automation contract for test.' });

    const selfRoutine = server.scheduler.createAutomation('main', {
      name: 'Watcher Routine',
      triggerType: 'cron',
      cron: '*/10 * * * *',
      prompt: 'Check status and disable yourself when done',
      enabled: true,
    });
    const otherRoutine = server.scheduler.createAutomation('main', {
      name: 'Protected Routine',
      triggerType: 'cron',
      cron: '0 8 * * *',
      prompt: 'Original protected prompt',
      enabled: true,
    });
    selfId = selfRoutine.id;
    otherId = otherRoutine.id;

    await server.kernel.runHiddenTurn('main', admin.id, 'Run watcher check', {
      role: 'automation',
      automationRun: {
        runId: 'run-watcher-1',
        automationId: selfId,
        automationName: selfRoutine.name,
        startedAtMs: Date.now(),
        runTimeoutMs: 15_000,
        unattendedPolicy: 'ask',
      },
    });
    await server.kernel.drainAgent('main');

    // ToolSearch is active in deferred mode or routine tools are directly offered; verify none of the 4 are stripped from permitted set
    // and non-routine denied tools remain hidden.
    expect(capturedMessagesText).toContain(selfId);
    expect(capturedIsolatedToolNames).not.toContain('ManagePlugin');
    expect(capturedIsolatedToolNames).not.toContain('UpdateProfile');

    // Self-scoped disable + update succeeded
    const updatedSelf = server.scheduler.getAutomation('main', selfId);
    expect(updatedSelf?.enabled).toBe(false);
    expect(updatedSelf?.name).toBe('Watcher Completed');

    // Follow-up routine created
    const allRoutines = server.scheduler.listForAgent('main');
    const createdFollowup = allRoutines.find((r) => r.name === 'Follow-up Watcher');
    expect(createdFollowup).toBeTruthy();
    expect(createdFollowup?.cron).toBe('*/15 * * * *');

    // Cross-automation mutations were blocked and left otherRoutine intact
    const intactOther = server.scheduler.getAutomation('main', otherId);
    expect(intactOther?.enabled).toBe(true);
    expect(intactOther?.prompt).toBe('Original protected prompt');

    const deniedLogs = server.db.db
      .prepare("SELECT detail_json FROM security_audit_logs WHERE event_type = 'automation.tool_denied' ORDER BY created_at_ms ASC")
      .all() as Array<{ detail_json: string }>;
    const deniedToolNames = deniedLogs.map((r) => (JSON.parse(r.detail_json) as { toolName?: string }).toolName);
    expect(deniedToolNames).toEqual(expect.arrayContaining(['SetRoutineEnabled', 'UpdateRoutine', 'DeleteRoutine']));

    // 3. Automation turn without automationRun context denies both SetRoutineEnabled and CreateRoutine
    const countBeforeNoCtx = server.scheduler.listForAgent('main').length;
    await server.kernel.runHiddenTurn('main', admin.id, 'Run without automation context', {
      role: 'automation',
    });
    await server.kernel.drainAgent('main');
    expect(server.scheduler.listForAgent('main').length).toBe(countBeforeNoCtx);
    expect(server.scheduler.getAutomation('main', otherId)?.enabled).toBe(true);

    const deniedLogsAfterNoCtx = server.db.db
      .prepare("SELECT detail_json FROM security_audit_logs WHERE event_type = 'automation.tool_denied' ORDER BY created_at_ms DESC LIMIT 2")
      .all() as Array<{ detail_json: string }>;
    const noCtxToolNames = deniedLogsAfterNoCtx.map((r) => (JSON.parse(r.detail_json) as { toolName?: string }).toolName);
    expect(noCtxToolNames).toEqual(expect.arrayContaining(['SetRoutineEnabled', 'CreateRoutine']));

    // 4. Direct tool executor defense-in-depth also enforces self-scope when automationRun is supplied
    const directCross = await server.kernel.tools.execute(
      'main',
      admin.id,
      'SetRoutineEnabled',
      { id: otherId, enabled: false },
      {
        automationRun: {
          runId: 'run-direct-1',
          automationId: selfId,
          automationName: 'Watcher',
          startedAtMs: Date.now(),
          runTimeoutMs: 15_000,
          unattendedPolicy: 'ask',
        },
      },
    );
    expect(directCross.isError).toBe(true);
    expect((directCross.output as { blockedByRolePolicy?: boolean }).blockedByRolePolicy).toBe(true);
    expect(server.scheduler.getAutomation('main', otherId)?.enabled).toBe(true);

    // Self-scoped DeleteRoutine works too
    const directSelfDelete = await server.kernel.tools.execute(
      'main',
      admin.id,
      'DeleteRoutine',
      { id: selfId },
      {
        automationRun: {
          runId: 'run-direct-2',
          automationId: selfId,
          automationName: 'Watcher',
          startedAtMs: Date.now(),
          runTimeoutMs: 15_000,
          unattendedPolicy: 'ask',
        },
      },
    );
    expect(directSelfDelete.isError).toBeFalsy();
    expect(server.scheduler.getAutomation('main', selfId)).toBeNull();
  });
});
