import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { buildBasePromptForRole } from '../src/kernel/prompt-assembler.js';
import { estimateTextTokens, READ_ONLY_CONCURRENT_TOOLS } from '../src/kernel/engine/index.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockChatReply {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  delayMs?: number;
}

function startMockOpenAi(
  handler: (
    body: { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> },
    callIndex: number,
  ) => MockChatReply | Promise<MockChatReply>,
) {
  let count = 0;
  return new Promise<{
    url: string;
    calls: Array<{ messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string } }> }>;
    close: () => Promise<void>;
  }>((resolve) => {
    const calls: Array<{
      messages: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
    }> = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        calls.push(body);
        const idx = ++count;
        const reply = await handler(body, idx);

        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, reply.delayMs);
            req.on('close', () => {
              clearTimeout(t);
              r();
            });
          });
          if (req.destroyed || res.writableEnded) return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (reply.text) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`);
        }
        if (reply.toolCalls && reply.toolCalls.length > 0) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: reply.toolCalls.map((tc, i) => ({
                      index: i,
                      id: tc.id,
                      type: 'function',
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

async function bootServer(baseUrl: string, opts: { autoOnboarding?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p5-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Phase5Test' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl, apiKey: 'sk-mock-key-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 1_000_000,
          summaryThresholdTokens: 750_000,
          contextMode: 'auto',
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  await server.start(false);
  if (opts.autoOnboarding) {
    server.kernel.setAutoOnboardingEnabled(true);
  }
  return { server, client: new HostHttpClient({ baseUrl: server.url, token }), userId: admin.id, token };
}

describe('Phase 5: Auto-welcome onboarding, real context inspector, full tool suite & prompt parity', () => {
  it('auto-sends welcome message on createAgent when enabled, supports suppression, kickstart idempotency, and user preemption', async () => {
    let releaseSlowWelcome!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowWelcome = r;
    });
    const mock = await startMockOpenAi(async (body) => {
      const joined = body.messages.map((m) => String(m.content ?? '')).join('\n');
      if (joined.includes('[首次启动]') && joined.includes('SlowGreet')) {
        await Promise.race([slowGate, new Promise<void>((r) => setTimeout(r, 800))]);
        return { text: 'Slow welcome' };
      }
      if (joined.includes('[首次启动]')) {
        return { text: '你好！我是新来的助手，你想先让我帮你做什么？' };
      }
      return { text: '收到你的问题了，马上处理！' };
    });

    const { server, client, token } = await bootServer(mock.url, { autoOnboarding: true });

    // 1) Auto-welcome fires on createAgent without any visible user message
    const { agent: welcomeBot } = await client.createAgent({ name: 'WelcomeBot' });
    await server.kernel.drainAgent(welcomeBot.id);
    const entries = (await client.getAgentTranscriptTail({ id: welcomeBot.id })).entries;
    expect(entries.some((e) => e.kind === 'message' && (e as { role?: string }).role === 'user')).toBe(false);
    const greeting = entries.find((e) => e.kind === 'send-message') as { message?: { content?: string } } | undefined;
    expect(greeting?.message?.content).toContain('你好');

    // 2) kickstartAgent returns false once transcript is non-empty
    const kickDone = await fetch(`${server.url}/api/kickstartAgent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: welcomeBot.id }),
    });
    expect(await kickDone.json()).toEqual({ isIntroductionInFlight: false });

    // 3) isIntroductionSuppressed prevents onboarding
    const supRes = await fetch(`${server.url}/api/createAgent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'QuietBot', isIntroductionSuppressed: true }),
    });
    const supBody = (await supRes.json()) as { agent: { id: string } };
    await server.kernel.drainAgent(supBody.agent.id);
    expect((await client.getAgentTranscriptTail({ id: supBody.agent.id })).entries).toHaveLength(0);

    // 4) User message supersedes in-flight onboarding cleanly
    const { agent: slowBot } = await client.createAgent({ name: 'SlowGreet' });
    await new Promise((r) => setTimeout(r, 30));
    await client.sendPrompt({ agentId: slowBot.id, clientNonce: 'p5-user-first', prompt: '直接帮我算 1+1' });
    releaseSlowWelcome();
    await server.kernel.drainAgent(slowBot.id);
    const slowEntries = (await client.getAgentTranscriptTail({ id: slowBot.id })).entries;
    expect(slowEntries.some((e) => e.kind === 'send-message' && String((e as { message?: { content?: string } }).message?.content ?? '').includes('收到你的问题了'))).toBe(true);
  });

  it('inspectContext computes real system prompt + tool schema tokens (no hardcoded 180) and updates after turns', async () => {
    const mock = await startMockOpenAi(() => ({ text: 'Hello real context!' }));
    const { server, client } = await bootServer(mock.url);
    const { agent } = await client.createAgent({ name: 'ContextBot', description: 'Tracks real token usage' });

    const fresh = server.kernel.inspectContext(agent.id, true, 'all') as {
      usedTokens: number;
      contextWindowTokens: number;
      breakdown: { system: number; tools: number; conversation: number; toolResults: number };
      compaction: { entryCount: number; thresholdTokens: number };
      items?: Array<{ id: string; category: string; tokens: number }>;
    };

    expect(fresh.contextWindowTokens).toBe(1_000_000);
    expect(fresh.breakdown.system).toBeGreaterThan(1_000);
    expect(fresh.breakdown.tools).toBeGreaterThan(2_000);
    expect(fresh.breakdown.conversation).toBe(0);
    expect(fresh.compaction.entryCount).toBe(0);
    expect(fresh.compaction.thresholdTokens).toBe(750_000);
    expect(fresh.usedTokens).toBe(fresh.breakdown.system + fresh.breakdown.tools);
    expect(fresh.items?.some((it) => it.id === 'system-prompt' && it.category === 'system')).toBe(true);
    expect(fresh.items?.some((it) => it.id === 'tool-schemas' && it.category === 'tools')).toBe(true);

    await client.sendPrompt({ agentId: agent.id, clientNonce: 'p5-ctx-1', prompt: '请介绍一下你自己' });
    await server.kernel.drainAgent(agent.id);

    const after = server.kernel.inspectContext(agent.id, false) as typeof fresh;
    expect(after.breakdown.conversation).toBeGreaterThan(0);
    expect(after.compaction.entryCount).toBeGreaterThanOrEqual(2);
    expect(after.usedTokens).toBeGreaterThan(fresh.usedTokens);
  });

  it('supports full original Host tool suite: Bot CRUD, self profile/skills, groups, notes, routines, HostSystemInfo, and box_edit_file/glob/grep', async () => {
    const mock = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, userId } = await bootServer(mock.url);
    const tools = server.kernel.tools;

    // 1) Read-only concurrent registry check
    for (const ro of [
      'ListAgents',
      'ListGroupBots',
      'ReadGroupChat',
      'ListNotes',
      'ReadNote',
      'SearchNotes',
      'InspectRoutineSchedule',
      'HostSystemInfo',
      'box_glob',
      'box_grep',
    ]) {
      expect(READ_ONLY_CONCURRENT_TOOLS.has(ro)).toBe(true);
    }

    // 2) Bot management CRUD
    const createdBot = await tools.execute('main', userId, 'CreateAgent', {
      name: 'test2',
      title: 'Helper',
      description: 'Second teammate bot',
    });
    expect(createdBot.isError).toBeFalsy();
    const bot2Id = String((createdBot.output as { id?: string }).id ?? '');
    expect(bot2Id).toMatch(/^bot-/);

    const listAgents = await tools.execute('main', userId, 'ListAgents', {});
    expect((listAgents.output as { agents: Array<{ id: string }> }).agents.some((a) => a.id === bot2Id)).toBe(true);

    const updatedBot = await tools.execute('main', userId, 'UpdateAgent', {
      agentId: bot2Id,
      title: 'Senior Helper',
    });
    expect(updatedBot.isError).toBeFalsy();
    expect(server.db.getAgentRecord(bot2Id)?.title).toBe('Senior Helper');

    const refuseMainDel = await tools.execute('main', userId, 'DeleteAgent', { agentId: 'main' });
    expect(refuseMainDel.isError).toBe(true);

    // 3) Self profile + skills CRUD
    const selfUpd = await tools.execute('main', userId, 'UpdateProfile', {
      title: 'Lead Assistant',
    });
    expect(selfUpd.isError).toBeFalsy();
    expect(server.db.getAgentRecord('main')?.title).toBe('Lead Assistant');

    const skCreate = await tools.execute('main', userId, 'UpdateSkill', {
      name: 'Release Checklist',
      description: 'Steps before shipping',
      content: '1. Run tests\n2. Build bundle',
    });
    expect(skCreate.isError).toBeFalsy();
    const skId = String((skCreate.output as { skill: { id: string } }).skill.id);

    const skUpd = await tools.execute('main', userId, 'UpdateSkill', {
      id: skId,
      name: 'Release Checklist v2',
      content: '1. Run tests\n2. Build\n3. Deploy',
    });
    expect(skUpd.isError).toBeFalsy();
    expect((skUpd.output as { updated: boolean }).updated).toBe(true);

    const skDel = await tools.execute('main', userId, 'DeleteSkill', { id: skId });
    expect(skDel.isError).toBeFalsy();

    // 4) Group chat orchestration
    const grpCreate = await tools.execute('main', userId, 'CreateGroupChat', {
      name: 'Ops Room',
      memberAgentIds: ['main', bot2Id],
    });
    expect(grpCreate.isError).toBeFalsy();
    const grpId = String((grpCreate.output as { group: { id: string } }).group.id);

    const grpList = await tools.execute('main', userId, 'ListGroupBots', {});
    expect((grpList.output as { groups: Array<{ id: string }> }).groups.some((g) => g.id === grpId)).toBe(true);

    const grpPost = await tools.execute('main', userId, 'PostToGroupChat', {
      groupId: grpId,
      message: 'Status check from main',
    });
    expect(grpPost.isError).toBeFalsy();

    const grpRead = await tools.execute('main', userId, 'ReadGroupChat', { groupId: grpId });
    expect(JSON.stringify(grpRead.output)).toContain('Status check from main');

    const grpRemove = await tools.execute('main', userId, 'ManageGroupMembers', {
      groupId: grpId,
      action: 'remove',
      memberAgentIds: [bot2Id],
    });
    expect(grpRemove.isError).toBeFalsy();
    expect((grpRemove.output as { memberIds: string[] }).memberIds).toEqual(['main']);

    // Delete teammate bot cleanly
    const delBot2 = await tools.execute('main', userId, 'DeleteAgent', { agentId: bot2Id });
    expect(delBot2.isError).toBeFalsy();
    expect(server.db.getAgentRecord(bot2Id)).toBeNull();

    // 5) Notes CRUD
    const wNote = await tools.execute('main', userId, 'WriteNote', {
      title: 'Architecture Notes',
      content: 'RokBot uses a trimmed Cursor-parity engine with SQLite persistence.',
    });
    expect(wNote.isError).toBeFalsy();
    const noteId = String((wNote.output as { note: { id: string } }).note.id);

    const lNotes = await tools.execute('main', userId, 'ListNotes', {});
    expect((lNotes.output as { notes: Array<{ id: string }> }).notes.some((n) => n.id === noteId)).toBe(true);

    const rNote = await tools.execute('main', userId, 'ReadNote', { docId: noteId });
    expect(JSON.stringify(rNote.output)).toContain('SQLite persistence');

    const sNotes = await tools.execute('main', userId, 'SearchNotes', { query: 'cursor-parity' });
    expect((sNotes.output as { matches: Array<{ id: string }> }).matches.some((m) => m.id === noteId)).toBe(true);

    const dNote = await tools.execute('main', userId, 'DeleteNote', { docId: noteId });
    expect(dNote.isError).toBeFalsy();

    // 6) Routines schedule inspection, enable/disable, delete
    const rCreate = await tools.execute('main', userId, 'CreateRoutine', {
      name: 'Morning Digest',
      triggerType: 'cron',
      cron: '0 9 * * *',
      prompt: 'Summarize open tasks',
    });
    expect(rCreate.isError).toBeFalsy();
    const rId = String((rCreate.output as { routine: { id: string } }).routine.id);

    const rInspect = await tools.execute('main', userId, 'InspectRoutineSchedule', { id: rId });
    const inspList = (rInspect.output as { routines: Array<{ id: string; enabled: boolean; nextRunIso: string | null }> }).routines;
    expect(inspList[0]?.enabled).toBe(true);
    expect(inspList[0]?.nextRunIso).toBeTruthy();

    const rDisable = await tools.execute('main', userId, 'SetRoutineEnabled', { id: rId, enabled: false });
    expect(rDisable.isError).toBeFalsy();
    const rInspect2 = await tools.execute('main', userId, 'InspectRoutineSchedule', { id: rId });
    expect((rInspect2.output as { routines: Array<{ enabled: boolean }> }).routines[0]?.enabled).toBe(false);

    const rDel = await tools.execute('main', userId, 'DeleteRoutine', { id: rId });
    expect(rDel.isError).toBeFalsy();

    // 7) HostSystemInfo
    const sysInfo = await tools.execute('main', userId, 'HostSystemInfo', {});
    expect(sysInfo.isError).toBeFalsy();
    expect(JSON.stringify(sysInfo.output)).not.toContain('sk-mock-key');
    expect((sysInfo.output as { nodeVersion: string }).nodeVersion).toMatch(/^v\d+/);

    // 8) Precision box tools (mocked box client)
    let boxFileContent = 'const a = 1;\nconst b = 2;\n';
    const mockBoxClient = {
      readFileChunk: async () => ({
        path: '/workspace/app.ts',
        data: Buffer.from(boxFileContent, 'utf8').toString('base64'),
        offset: 0,
        length: boxFileContent.length,
        size: boxFileContent.length,
        eof: true,
        sha256: 'abc',
      }),
      writeFileChunk: async (req: { data: string }) => {
        boxFileContent = Buffer.from(req.data, 'base64').toString('utf8');
        return { ok: true };
      },
      exec: async (req: { cmd: string[] }) => {
        if (req.cmd[0] === 'python3') {
          return { exitCode: 0, stdout: JSON.stringify(['/workspace/app.ts']), stderr: '' };
        }
        return { exitCode: 0, stdout: '/workspace/app.ts:1:const a = 10;\n', stderr: '' };
      },
    };
    const origGetClient = server.boxManager.getClientForAgent.bind(server.boxManager);
    const origResolve = server.boxManager.resolveBoxForAgent.bind(server.boxManager);
    server.boxManager.resolveBoxForAgent = () => ({ kind: 'global', mode: 'local' } as ReturnType<typeof origResolve>);
    server.boxManager.getClientForAgent = () => mockBoxClient as unknown as ReturnType<typeof origGetClient>;
    try {
      const editRes = await tools.execute('main', userId, 'box_edit_file', {
        path: '/workspace/app.ts',
        oldString: 'const a = 1;',
        newString: 'const a = 10;',
      });
      expect(editRes.isError).toBeFalsy();
      expect(boxFileContent).toBe('const a = 10;\nconst b = 2;\n');

      const globRes = await tools.execute('main', userId, 'box_glob', { pattern: '**/*.ts' });
      expect((globRes.output as { matches: string[] }).matches).toEqual(['/workspace/app.ts']);

      const grepRes = await tools.execute('main', userId, 'box_grep', { pattern: 'const a' });
      expect((grepRes.output as { matches: string[] }).matches[0]).toContain('const a = 10');
    } finally {
      server.boxManager.getClientForAgent = origGetClient;
      server.boxManager.resolveBoxForAgent = origResolve;
    }
  });

  it('parent base prompt includes full behavioral rules and platform capability guidance', () => {
    const prompt = buildBasePromptForRole('parent');
    expect(estimateTextTokens(prompt)).toBeGreaterThan(2_500);
    for (const marker of [
      'CreateAgent',
      'UpdateProfile',
      'CreateGroupChat',
      'box_edit_file',
      'Proactive routines',
      'Never fabricate data',
      'Never send email or messages unasked',
      'When your action needs approval',
    ]) {
      expect(prompt.toLowerCase()).toContain(marker.toLowerCase());
    }
  });
});
