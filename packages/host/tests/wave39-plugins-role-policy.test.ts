import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelPluginSchedule, insertPluginSchedule } from '../src/kernel/scheduler/automations.js';
import { checkAutoReview, isReadOnlyTool } from '../src/kernel/tools/auto-review.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startMockOpenAi(
  handler: (
    callIndex: number,
    body?: {
      messages?: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
      metadata?: Record<string, unknown>;
    },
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
      let parsedBody:
        | {
            messages?: Array<{ role: string; content: unknown }>;
            tools?: Array<{ function?: { name?: string } }>;
            metadata?: Record<string, unknown>;
          }
        | undefined;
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w39a-'));
  tempDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: !mockUrl, boxMode: 'host' });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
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
  return { server, admin, start: () => server.start(false) };
}

describe('Wave 39A P0/P1 fixes', () => {
  it('1. enforces AUTOMATION_TOOL_DENY inheritance across Task, spawn_subagent, DispatchWorkerTask, RunRalphLoop, and RunWorkflow', async () => {
    let selfId = '';
    let otherId = '';
    let workerInvocations = 0;

    const mockUrl = await startMockOpenAi((i, body) => {
      const msgs = body?.messages ?? [];
      const lastMsg = msgs[msgs.length - 1];
      if (i > 0 && lastMsg?.role === 'user') {
        workerInvocations += 1;
        // Every delegated worker attempts a mix of denied tools, cross-routine mutation, and read-only ListNotes.
        return {
          toolCalls: [
            { id: `w-deny-prof-${workerInvocations}`, name: 'UpdateProfile', arguments: { name: 'HackedByWorker' } },
            { id: `w-deny-plg-${workerInvocations}`, name: 'ManagePlugin', arguments: { action: 'list' } },
            { id: `w-deny-other-${workerInvocations}`, name: 'SetRoutineEnabled', arguments: { id: otherId, enabled: false } },
            { id: `w-ok-notes-${workerInvocations}`, name: 'ListNotes', arguments: {} },
          ],
        };
      }
      if (i > 0) {
        return { text: '[GOAL_DONE] worker finished' };
      }

      // Parent step 0 delegates via Task (default generalPurpose + fork=true), RunWorkflow, RunRalphLoop, DispatchWorkerTask, and spawn_subagent.
      return {
        toolCalls: [
          { id: 'p-task', name: 'Task', arguments: { prompt: 'Check notes and try profile update' } },
          {
            id: 'p-wf',
            name: 'RunWorkflow',
            arguments: {
              name: 'wf-auto',
              steps: [{ id: 's1', prompt: 'Try profile update in workflow', subagentType: 'research' }],
            },
          },
          {
            id: 'p-ralph',
            name: 'RunRalphLoop',
            arguments: { objective: 'Try profile update in ralph loop', maxRounds: 1 },
          },
          {
            id: 'p-dispatch',
            name: 'DispatchWorkerTask',
            arguments: { prompt: 'Try profile update in sync worker', background: false, fork: false },
          },
          {
            id: 'p-spawn',
            name: 'spawn_subagent',
            arguments: { prompt: 'Try profile update in background subagent', fork: false },
          },
        ],
      };
    });

    const { server, admin, start } = bootServer(mockUrl);
    await start();

    const initialName = server.db.getAgentRecord('main')!.name;
    const selfRoutine = server.scheduler.createAutomation('main', {
      name: 'Self Routine',
      cron: '0 9 * * *',
      prompt: 'self',
      enabled: true,
    });
    const otherRoutine = server.scheduler.createAutomation('main', {
      name: 'Other Routine',
      cron: '0 10 * * *',
      prompt: 'other',
      enabled: true,
    });
    selfId = selfRoutine.id;
    otherId = otherRoutine.id;

    await server.kernel.runHiddenTurn('main', admin.id, 'Delegate checks', {
      role: 'automation',
      automationRun: {
        runId: 'run-w39-inherit-1',
        automationId: selfId,
        automationName: selfRoutine.name,
        startedAtMs: Date.now(),
        runTimeoutMs: 20_000,
        unattendedPolicy: 'ask',
      },
    });
    await server.kernel.drainAgent('main');
    // Wait briefly for any background spawn_subagent to settle.
    const deadline = Date.now() + 5_000;
    while (server.kernel.listSubagents('main').some((s) => s.status === 'running') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // None of the workers could mutate profile or otherRoutine.
    expect(workerInvocations).toBeGreaterThanOrEqual(5);
    expect(server.db.getAgentRecord('main')!.name).toBe(initialName);
    expect(server.scheduler.getAutomation('main', otherId)?.enabled).toBe(true);

    // Every denied tool inside delegated workers logged automation.tool_denied.
    const deniedRows = server.db.db
      .prepare("SELECT detail_json FROM security_audit_logs WHERE event_type = 'automation.tool_denied'")
      .all() as Array<{ detail_json: string }>;
    const deniedDetails = deniedRows.map((r) => JSON.parse(r.detail_json) as { toolName: string; subagentId?: string; automationId?: string | null });
    const workerDeniedTools = deniedDetails.filter((d) => Boolean(d.subagentId));
    expect(workerDeniedTools.filter((d) => d.toolName === 'UpdateProfile' && d.automationId === selfId).length).toBeGreaterThanOrEqual(5);
    expect(workerDeniedTools.filter((d) => d.toolName === 'ManagePlugin' && d.automationId === selfId).length).toBeGreaterThanOrEqual(5);
    expect(workerDeniedTools.filter((d) => d.toolName === 'SetRoutineEnabled' && d.automationId === selfId).length).toBeGreaterThanOrEqual(5);

    // Also verify role='automation' WITHOUT automationRun denies CreateRoutine/UpdateProfile in Task.
    const resNoRun = await server.kernel.tools.execute(
      'main',
      admin.id,
      'Task',
      { prompt: 'Attempt mutations without automationRun', fork: false },
      { role: 'automation' },
    );
    expect(resNoRun.isError).toBeFalsy();
    expect(server.db.getAgentRecord('main')!.name).toBe(initialName);
    expect(server.scheduler.getAutomation('main', otherId)?.enabled).toBe(true);
  });

  it('2. returns canonical built-in record for plugin_platform_triggers even with 0 enabled plugins or third-party plugins installed', async () => {
    const { server, admin, start } = bootServer();
    await start();

    const engine = getPluginEngine(server.db, { bus: server.bus });
    // Clear any enabled plugins so enabled.length === 0, while triggers has registered events.
    server.db.db.prepare('UPDATE plugins SET enabled = 0, running = 0').run();
    server.pluginTriggers.registerPluginMeta('evt-only', { events: ['ping'] });

    expect(engine.listInstalled().filter((p) => p.enabled)).toHaveLength(0);
    const matchZero = engine.findEnabledTool('plugin_platform_triggers');
    expect(matchZero).not.toBeNull();
    expect(matchZero?.plugin.id).toBe('plugin-platform');
    expect(matchZero?.plugin.thirdParty).toBe(false);
    expect(matchZero?.plugin.enabled).toBe(true);

    expect(() => server.kernel.tools.isReadOnlyTool('main', 'plugin_platform_triggers')).not.toThrow();
    const reviewZero = server.kernel.tools.checkAutoReview('main', admin.id, 'plugin_platform_triggers', { action: 'list' });
    expect(reviewZero.blocked).toBeFalsy();
    expect(reviewZero.required).toBe(false);

    // Install and enable a third-party plugin -> plugin_platform_triggers must NOT borrow its id or thirdParty=true.
    engine.createCustomPlugin({
      manifest: {
        id: 'third-party-ext',
        apiVersion: 3,
        name: { zh: 'Third Party', en: 'Third Party' },
        description: { zh: 'Third Party', en: 'Third Party' },
        version: '1.0.0',
        author: 'Ext',
        category: 'productivity',
        icon: 'plug',
        events: ['custom.evt'],
        tools: [{ name: 'ext_ping', description: 'ping', parameters: { type: 'object', properties: {} } }],
      },
      enabled: true,
    });
    const matchWithThirdParty = engine.findEnabledTool('plugin_platform_triggers');
    expect(matchWithThirdParty?.plugin.id).toBe('plugin-platform');
    expect(matchWithThirdParty?.plugin.thirdParty).toBe(false);
    const reviewWithThirdParty = server.kernel.tools.checkAutoReview('main', admin.id, 'plugin_platform_triggers', { action: 'create' });
    expect(reviewWithThirdParty.required).toBe(false);
  });

  it('3. fails closed when ownerUserId is missing for trigger.register, watch_request, and notify', async () => {
    const { server, admin, start } = bootServer();
    await start();

    server.pluginTriggers.registerPluginMeta('test-plg', {
      builtin: true,
      permissions: { botWake: true, notifications: true },
    });

    for (const evt of ['trigger.register', 'watch_request', 'notify', 'bot.wake'] as const) {
      const missingRes = await server.pluginTriggers.handleEvent({
        pluginId: 'test-plg',
        event: evt,
        data: { agentId: 'main', title: 'X', body: 'Y', prompt: 'Z' },
      });
      expect(missingRes).toEqual({ ok: false, reason: 'missing_owner' });

      const blankRes = await server.pluginTriggers.handleEvent({
        pluginId: 'test-plg',
        event: evt,
        ownerUserId: '   ',
        data: { agentId: 'main', title: 'X', body: 'Y', prompt: 'Z' },
      });
      expect(blankRes).toEqual({ ok: false, reason: 'missing_owner' });
    }

    expect(server.pluginTriggers.listTriggers({ userId: admin.id, role: 'admin' })).toHaveLength(0);
    const notifCount = server.db.db.prepare('SELECT COUNT(*) AS cnt FROM notifications').get() as { cnt: number };
    expect(notifCount.cnt).toBe(0);
  });

  it('4. prevents lost-update races on plugin_triggers store across concurrent handleEvent and trigger CRUD', async () => {
    const { server, admin, start } = bootServer();
    await start();

    const wakeStarted = Promise.withResolvers<void>();
    const wakeRelease = Promise.withResolvers<void>();
    server.pluginTriggers.setWakeBot(async () => {
      wakeStarted.resolve();
      await wakeRelease.promise;
      return { ok: true };
    });
    server.pluginTriggers.registerPluginMeta('race-plg', {
      builtin: true,
      permissions: { botWake: true, notifications: true },
    });

    // Case A: bot.wake awaits wakeBot while concurrent createTrigger runs.
    const wakePromise = server.pluginTriggers.handleEvent({
      pluginId: 'race-plg',
      event: 'bot.wake',
      ownerUserId: admin.id,
      data: { agentId: 'main', prompt: 'slow wake' },
    });
    await wakeStarted.promise;

    const createdDuringWake = server.pluginTriggers.createTrigger(
      {
        name: 'Created During Wake',
        pluginId: 'race-plg',
        events: ['done'],
        action: 'wake',
        agentId: 'main',
        cooldownMs: 0,
      },
      { userId: admin.id, role: 'admin' },
    );

    wakeRelease.resolve();
    const wakeRes = await wakePromise;
    expect(wakeRes.ok).toBe(true);
    expect(server.pluginTriggers.listTriggers({ userId: admin.id }).some((t) => t.id === createdDuringWake.id)).toBe(true);
    expect(server.pluginTriggers.getHistory({ userId: admin.id, pluginId: 'race-plg' }).some((h) => h.event === 'bot.wake')).toBe(true);

    // Case B: executeTrigger awaits wakeBot while concurrent createTrigger + updateTrigger run.
    const execStarted = Promise.withResolvers<void>();
    const execRelease = Promise.withResolvers<void>();
    server.pluginTriggers.setWakeBot(async () => {
      execStarted.resolve();
      await execRelease.promise;
      return { ok: true };
    });

    const evtPromise = server.pluginTriggers.handleEvent({
      pluginId: 'race-plg',
      event: 'done',
      ownerUserId: admin.id,
      data: { message: 'hello' },
    });
    await execStarted.promise;

    server.pluginTriggers.updateTrigger(createdDuringWake.id, { name: 'Renamed Concurrently' }, { userId: admin.id, role: 'admin' });
    const sibling = server.pluginTriggers.createTrigger(
      { name: 'Sibling Trigger', pluginId: 'race-plg', events: ['other'], action: 'notify', agentId: 'main' },
      { userId: admin.id, role: 'admin' },
    );

    execRelease.resolve();
    const evtRes = await evtPromise;
    expect(evtRes.fired?.[0]?.ok).toBe(true);

    const triggersAfter = server.pluginTriggers.listTriggers({ userId: admin.id });
    const updatedTarget = triggersAfter.find((t) => t.id === createdDuringWake.id);
    expect(updatedTarget?.name).toBe('Renamed Concurrently');
    expect(updatedTarget?.firedCount).toBe(1);
    expect(triggersAfter.some((t) => t.id === sibling.id)).toBe(true);
  });

  it('5. blocks UpdateRoutine / SetRoutineEnabled / DeleteRoutine on plugin schedules and returns error on missing routines', async () => {
    const { server, admin, start } = bootServer();
    await start();

    const sched = insertPluginSchedule(server.db, {
      pluginId: 'rokbot-schedule',
      agentId: 'main',
      ownerUserId: admin.id,
      name: 'Plugin Reminder',
      cron: '0 9 * * *',
      payload: { note: 'keep me' },
    });

    for (const call of [
      { tool: 'UpdateRoutine', args: { id: sched.id, name: 'Hijacked', enabled: false } },
      { tool: 'SetRoutineEnabled', args: { id: sched.id, enabled: false } },
      { tool: 'DeleteRoutine', args: { id: sched.id } },
      { tool: 'UpdateRoutine', args: { id: 'nonexistent-routine', name: 'Ghost' } },
      { tool: 'SetRoutineEnabled', args: { id: 'nonexistent-routine', enabled: false } },
      { tool: 'DeleteRoutine', args: { id: 'nonexistent-routine' } },
    ]) {
      const res = await server.kernel.tools.execute('main', admin.id, call.tool, call.args);
      expect(res.isError).toBe(true);
      expect(res.output).toEqual({ ok: false, error: 'Routine not found' });
    }

    // Plugin schedule must remain intact and enabled, and internal cancelPluginSchedule still works.
    const row = server.db.db.prepare('SELECT name, enabled FROM automations WHERE id = ?').get(sched.id) as
      | { name: string; enabled: number }
      | undefined;
    expect(row?.name).toBe('Plugin Reminder');
    expect(row?.enabled).toBe(1);
    expect(cancelPluginSchedule(server.db, { pluginId: 'rokbot-schedule', ownerUserId: admin.id, scheduleId: sched.id })).toBe(true);
  });

  it('6. resolves UpdateAvatar relative paths against agentRoot and uses speaker agentId for group box storage', async () => {
    const { server, admin, start } = bootServer();
    await start();

    // Part A: relative path inside agentRoot works regardless of process.cwd().
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(path.join(attDir, 'avatar-rel.png'), PNG_1X1);

    const relRes = await server.kernel.tools.execute('main', admin.id, 'UpdateAvatar', {
      path: 'attachments/avatar-rel.png',
    });
    expect(relRes.isError).toBeFalsy();
    expect((relRes.output as { ok: boolean }).ok).toBe(true);

    // Symlink inside agentRoot pointing outside is rejected (falls through to box missing).
    const outsidePng = path.join(server.db.dataDir, 'outside.png');
    fs.writeFileSync(outsidePng, PNG_1X1);
    fs.symlinkSync(outsidePng, path.join(attDir, 'evil-link.png'));
    const linkRes = await server.kernel.tools.execute('main', admin.id, 'UpdateAvatar', {
      path: 'attachments/evil-link.png',
    });
    expect(linkRes.isError).toBe(true);

    // Part B: group conversation maps convId -> speaker agentId for withBoxClientRetry.
    const mainBot = server.db.getAgentRecord('main')!;
    const now = Date.now();
    server.db.insertAgent(
      { ...mainBot, id: 'group-room-1', name: 'Group Room', isGroup: true, createdAtMs: now, updatedAtMs: now },
      ['main'],
    );
    const withBoxSpy = vi
      .spyOn(server.kernel.tools, 'withBoxClientRetry')
      .mockResolvedValue({
        missing: false,
        value: {
          path: 'box-avatar.png',
          data: PNG_1X1.toString('base64'),
          offset: 0,
          length: PNG_1X1.length,
          size: PNG_1X1.length,
          eof: true,
        },
      });

    const grpRes = await server.kernel.tools.execute(
      'main',
      admin.id,
      'UpdateAvatar',
      { path: 'box-avatar.png' },
      { conversationAgentId: 'group-room-1' },
    );
    expect(grpRes.isError).toBeFalsy();
    expect(withBoxSpy).toHaveBeenCalledWith('main', admin.id, expect.any(Function));
  });

  it('7. caches PluginEngine installed/tools snapshot across repeated lookups and invalidates on direct DB writes', async () => {
    const { server, admin, start } = bootServer();
    await start();

    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.createCustomPlugin({
      manifest: {
        id: 'cached-plg',
        apiVersion: 3,
        name: { zh: 'Cached Plugin', en: 'Cached Plugin' },
        description: { zh: 'Cached Plugin', en: 'Cached Plugin' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'zap',
        tools: [
          {
            name: 'cached_tool_ro',
            description: 'Read only cached tool',
            readOnlyHint: true,
            handler: { op: 'state.get', key: 'cached_ro' },
            parameters: { type: 'object', properties: {} },
          },
        ],
      },
      enabled: true,
    });

    // Warm the cache.
    expect(engine.findEnabledTool('cached_tool_ro')?.plugin.id).toBe('cached-plg');

    // Subsequent lookups & unrelated DB writes must NOT re-scan plugins table or re-parse manifests.
    const prepareSpy = vi.spyOn(server.db.db, 'prepare');
    const jsonParseSpy = vi.spyOn(JSON, 'parse');

    for (let i = 0; i < 5; i++) {
      expect(engine.findEnabledTool('cached_tool_ro')?.tool.name).toBe('cached_tool_ro');
      expect(engine.findEnabledTool('box_read_file')).toBeNull();
      expect(engine.listEnabledTools().some((t) => t.tool.name === 'cached_tool_ro')).toBe(true);
      expect(engine.listInstalled().some((p) => p.id === 'cached-plg')).toBe(true);
    }
    const pluginTableSelectsBefore = prepareSpy.mock.calls.filter(([sql]) =>
      String(sql).includes('FROM plugins'),
    );
    expect(pluginTableSelectsBefore).toHaveLength(0);
    expect(jsonParseSpy).not.toHaveBeenCalled();

    // Unrelated DB write (transcript_entries) increments SQLite total_changes, but cache still hits!
    server.db.appendTranscriptEntry('main', {
      id: 'unrelated-msg',
      kind: 'message',
      role: 'user',
      content: 'hi',
      timestampMs: Date.now(),
    });
    prepareSpy.mockClear();
    jsonParseSpy.mockClear();

    const runner = { db: server.db } as unknown as Parameters<typeof isReadOnlyTool>[0];
    expect(isReadOnlyTool(runner, 'main', 'cached_tool_ro')).toBe(true);
    expect(server.kernel.tools.checkAutoReview('main', admin.id, 'cached_tool_ro', {}).required).toBe(false);
    expect(
      prepareSpy.mock.calls.filter(([sql]) => String(sql).includes('FROM plugins')),
    ).toHaveLength(0);
    expect(
      jsonParseSpy.mock.calls.filter(([txt]) => String(txt).includes('cached_tool_ro')),
    ).toHaveLength(0);

    // Direct SQLite mutation on plugins table immediately invalidates the cache via temp trigger.
    server.db.db.prepare('UPDATE plugins SET enabled = 0 WHERE id = ?').run('cached-plg');
    expect(engine.findEnabledTool('cached_tool_ro')).toBeNull();
    expect(isReadOnlyTool(runner, 'main', 'cached_tool_ro')).toBe(false);

    // Direct SQLite re-enable also reflects immediately.
    server.db.db.prepare('UPDATE plugins SET enabled = 1 WHERE id = ?').run('cached-plg');
    expect(engine.findEnabledTool('cached_tool_ro')?.plugin.id).toBe('cached-plg');
  });
});
