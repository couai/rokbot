import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { GroupOrchestrator } from '../src/kernel/group-orchestrator.js';
import { PENDING_WORK_SCOPE } from '../src/kernel/turn-continuity.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface ModelCall {
  /** The member whose turn this is. */
  speaker: string;
  /** How many times this member was asked before, in this test. */
  nth: number;
  /** The last user-role message: a hidden prompt when the turn has one. */
  lastPrompt: string;
}

type Reply = string | { tool: string; args: Record<string, unknown> };

/** A Host with one group. Every member runs its own model, so the mock knows who is speaking. */
async function groupHost(memberNames: string[], reply: (call: ModelCall) => Reply | Promise<Reply>) {
  const calls: ModelCall[] = [];
  const llm = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    const speaker = memberNames[Number(body.model.replace('member-', ''))] ?? body.model;
    const call: ModelCall = {
      speaker,
      nth: calls.filter((c) => c.speaker === speaker).length,
      lastPrompt: String(body.messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''),
    };
    calls.push(call);
    const out = await reply(call);
    const delta =
      typeof out === 'string'
        ? { content: out }
        : {
            tool_calls: [
              {
                index: 0,
                id: `call-${calls.length}`,
                type: 'function',
                function: { name: out.tool, arguments: JSON.stringify(out.args) },
              },
            ],
          };
    const finish = typeof out === 'string' ? 'stop' : 'tool_calls';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => llm.close(resolve)));
  const { port } = llm.address() as { port: number };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-group-relay-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const boot = () => {
    const host = createHostServer({ dataDir, port: 0, forceDemoLlm: false, recoveryResumeDelayMs: 10 });
    cleanups.push(() => host.stop());
    return host;
  };
  const server = boot();
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' });
  await server.start(false);
  const client = new HostHttpClient({ baseUrl: server.url, token });
  const members: Array<{ id: string; name: string }> = [];
  for (const name of memberNames) members.push((await client.createAgent({ name, kickstart: false })).agent);
  const { agent: group } = await client.createGroup({ name: 'Room', memberAgentIds: members.map((m) => m.id) } as never);
  const profile = (id: string) => ({
    id,
    name: id,
    providerId: 'p',
    model: id,
    contextWindowTokens: 200_000,
    summaryThresholdTokens: 150_000,
  });
  const route = (profileId: string) => ({ profileId, effort: 'default', fallbacks: [] });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p', name: 'Mock', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-x' }],
      profiles: [profile('other'), ...members.map((_, i) => profile(`member-${i}`))],
      defaultRoute: route('other'),
      botRoutes: Object.fromEntries(members.map((m, i) => [m.id, route(`member-${i}`)])),
      scenarioRoutes: {},
    } as never,
    'ok',
    null,
  );

  const posts = (host: HostServer = server, agentId = group.id) =>
    (host.db.getTranscriptTail(agentId, undefined, 500).entries as Array<Record<string, any>>)
      .filter((e) => e.kind === 'send-message' && e.message?.type === 'text')
      .map((e) => `${e.author?.name ?? 'Bot'}: ${e.message.content}`);
  const settled = async (host: HostServer = server) => {
    await vi.waitFor(() => expect(host.kernel.isAgentBusy(group.id)).toBe(false), { timeout: 10_000, interval: 20 });
  };
  const say = async (prompt: string) => {
    await client.sendPrompt({ agentId: group.id, clientNonce: crypto.randomUUID(), prompt });
  };
  return { server, client, userId, group, members, calls, posts, settled, say, boot };
}

describe('group relay', () => {
  it('lets a lead hand out and review every step, and ends with its report', async () => {
    const steps = ['资讯收集', '资料归档', '短视频编导', '视频制作', '平台发布'];
    const { say, settled, posts, calls } = await groupHost(['李特助', ...steps.map((s) => `Minecraft ${s}`)], (call) => {
      if (call.speaker !== '李特助') return `@李特助 ${call.speaker} 完成`;
      const step = steps[call.nth];
      return step ? `@Minecraft ${step} 请开始` : '今天的视频已发布。';
    });
    await say('@李特助 开始今天的制作');
    await settled();

    expect(posts()).toEqual([
      ...steps.flatMap((s) => [`李特助: @Minecraft ${s} 请开始`, `Minecraft ${s}: @李特助 Minecraft ${s} 完成`]),
      '李特助: 今天的视频已发布。',
    ]);
    expect(calls).toHaveLength(11);
  });

  it('stops two members that keep addressing each other', async () => {
    const { server, say, settled, posts } = await groupHost(['Alpha', 'Beta'], ({ speaker }) =>
      speaker === 'Alpha' ? '@Beta your turn' : '@Alpha your turn',
    );
    await say('@Alpha go');
    await settled();
    expect(posts()).toHaveLength(server.kernel.groupOrchestrator.maxHops);
  });

  it('hands over on any post of a turn, not only its last one', async () => {
    const { say, settled, posts } = await groupHost(['Alpha', 'Beta'], ({ speaker, nth }) => {
      if (speaker === 'Beta') return 'done';
      const sends = ['@Beta please check', 'I will wait for the result.'];
      return sends[nth] ? { tool: 'SendToUser', args: { content: sends[nth] } } : '(no reply needed)';
    });
    await say('@Alpha go');
    await settled();
    expect(posts()).toEqual(['Alpha: @Beta please check', 'Alpha: I will wait for the result.', 'Beta: done']);
  });

  it('answers a user message between two steps and then goes on with the relay', async () => {
    let interrupt = async () => {};
    const { say, settled, posts } = await groupHost(['Lead', 'Worker', 'Helper'], async ({ speaker, nth }) => {
      if (speaker === 'Helper') return 'status: step one is running';
      if (speaker === 'Worker') {
        await interrupt();
        return '@Lead step one done';
      }
      return nth === 0 ? '@Worker step one' : 'all done';
    });
    interrupt = () => say('@Helper how is it going?');
    await say('@Lead go');
    await settled();
    expect(posts()).toEqual([
      'Lead: @Worker step one',
      'Worker: @Lead step one done',
      'Helper: status: step one is running',
      'Lead: all done',
    ]);
  });

  it('does not wake a member again for a message it already answered in the turn in between', async () => {
    let interrupt = async () => {};
    const { say, settled, posts } = await groupHost(['Lead', 'Worker'], async ({ speaker, nth }) => {
      if (speaker === 'Worker') {
        await interrupt();
        return '@Lead step one done';
      }
      return nth === 0 ? '@Worker step one' : `report ${nth}`;
    });
    interrupt = () => say('@Lead status?');
    await say('@Lead go');
    await settled();
    expect(posts()).toEqual(['Lead: @Worker step one', 'Worker: @Lead step one done', 'Lead: report 1']);
  });

  it('posts message_agent between members in the group and lets the addressed member answer there', async () => {
    const { server, members, say, settled, posts } = await groupHost(['Alpha', 'Beta'], ({ speaker, nth }) => {
      if (speaker === 'Beta') return 'on it';
      return nth === 0 ? { tool: 'message_agent', args: { toAgentName: 'Beta', message: 'please draft it' } } : '(no reply needed)';
    });
    await say('@Alpha go');
    await settled();
    expect(posts()).toEqual(['Alpha: @Beta please draft it', 'Beta: on it']);
    for (const member of members) {
      expect(JSON.stringify(server.db.getTranscriptTail(member.id).entries)).not.toContain('please draft it');
    }
  });

  it('wakes the next member once when a post in the own group also asks for replies', async () => {
    let groupId = '';
    const { group, say, settled, posts } = await groupHost(['Lead', 'Worker', 'Helper'], ({ speaker, nth }) => {
      if (speaker === 'Lead') return nth === 0 ? '@Worker step one' : `report ${nth}`;
      return nth === 0
        ? { tool: 'PostToGroupChat', args: { groupId, message: '@Lead done', triggerReplies: true } }
        : '(no reply needed)';
    });
    groupId = group.id;
    await say('@Lead go');
    await settled();
    expect(posts()).toEqual(['Lead: @Worker step one', 'Worker: @Lead done', 'Lead: report 1']);
  });

  it('does not wake the sender for a post from its 1:1 chat that asks for replies', async () => {
    const { server, userId, group, members, settled, posts } = await groupHost(['Alpha', 'Beta'], () => 'noted');
    await server.kernel.tools.execute(members[0]!.id, userId, 'PostToGroupChat', {
      groupId: group.id,
      message: 'the report is ready',
      triggerReplies: true,
    });
    await settled();
    expect(posts()).toEqual(['Alpha: the report is ready', 'Beta: noted']);
  });

  it('lets the member a user calls by name answer, without an @', async () => {
    const { say, settled, posts } = await groupHost(['Minecraft 资讯收集', '李特助'], () => '在进行第二步');
    await say('李特助，现在到哪一步了？');
    await settled();
    expect(posts()).toEqual(['李特助: 在进行第二步']);
  });

  it('wakes only the member that started background work when it finishes', async () => {
    const { server, userId, group, members, settled, posts, calls } = await groupHost(['Alpha', 'Beta', 'Gamma'], ({ speaker, lastPrompt }) =>
      lastPrompt === 'render the video' ? 'rendered' : `${speaker} reports the result`,
    );
    server.kernel.spawnBackgroundSubagent({
      parentAgentId: members[1]!.id,
      conversationAgentId: group.id,
      userId,
      prompt: 'render the video',
      subagentType: 'generalPurpose',
    });
    await vi.waitFor(() => expect(posts()).toHaveLength(1), { timeout: 10_000 });
    await settled();
    expect(posts()).toEqual(['Beta: Beta reports the result']);
    expect(calls.some((c) => c.speaker !== 'Beta')).toBe(false);
  });

  it('returns a form answer to the member that asked, also while the group is busy', async () => {
    const submitted = Promise.withResolvers<void>();
    const { server, group, members, say, settled, posts } = await groupHost(['Alpha', 'Beta', 'Gamma'], async ({ speaker }) => {
      if (speaker === 'Alpha') await submitted.promise;
      return `${speaker} continues`;
    });
    server.db.appendTranscriptEntry(group.id, {
      kind: 'send-message',
      id: 'card-1',
      streaming: false,
      author: { id: members[1]!.id, name: 'Beta', kind: 'agent' },
      message: { type: 'user-form', form: { title: 'Account', fields: [] } },
      formResolution: null,
      timestampMs: Date.now(),
    } as never);
    await say('@Alpha go');
    server.kernel.submitUserForm(group.id, 'card-1', { account: 'a' });
    submitted.resolve();
    await settled();
    expect(posts()).toEqual(['Alpha: Alpha continues', 'Beta: Beta continues']);
  });

  it('shows a routine in the group once and does not repeat it to members that speak later', async () => {
    const { server, group, settled, posts, calls } = await groupHost(['Lead', 'Worker'], ({ speaker, nth }) => {
      if (speaker === 'Worker') return '@Lead done';
      return nth === 0 ? '@Worker go' : 'published';
    });
    const routine = server.scheduler.createAutomation(group.id, {
      name: 'Daily video',
      prompt: '@Lead run the daily workflow',
      cron: '0 9 * * *',
    } as never);
    await server.scheduler.triggerNow(group.id, routine.id);
    await settled();
    expect(posts()).toEqual(['Lead: @Worker go', 'Worker: @Lead done', 'Lead: published']);
    const lines = (server.db.getTranscriptTail(group.id).entries as Array<Record<string, any>>).filter((e) => e.kind === 'message');
    expect(lines.map((e) => e.content)).toEqual(['Routine · Daily video\n\n@Lead run the daily workflow']);
    expect(calls.slice(1).map((c) => c.lastPrompt)).toEqual([
      expect.stringContaining('Lead addressed you'),
      expect.stringContaining('Worker addressed you'),
    ]);
  });

  it('resumes with the member that was working when the Host stopped', async () => {
    const { server, userId, group, members, posts, settled, boot } = await groupHost(['Lead', 'Worker', 'Helper'], ({ speaker }) => `${speaker} resumed`);
    server.db.updateAgentFields(group.id, { isRunning: true });
    const now = Date.now();
    await server.stop();
    const second = boot();
    second.db.setJsonScope(PENDING_WORK_SCOPE, {
      version: 1,
      pending: [
        {
          agentId: group.id,
          kind: 'turn',
          workId: 'turn-1',
          title: '@Lead go',
          prompt: '@Lead go',
          userId,
          role: 'parent',
          speakerIds: [members[1]!.id],
          status: 'running',
          hostBootId: 'earlier-boot',
          markedAtMs: now,
          startedAtMs: now,
          lastProgressAtMs: now,
          lastSeenAtMs: now,
        },
      ],
    });
    // The ledger reads its file when the Host is created.
    await second.stop();
    const third = boot();
    await third.start(true);
    await vi.waitFor(() => expect(posts(third)).toHaveLength(1), { timeout: 10_000 });
    await settled(third);
    expect(posts(third)).toEqual(['Worker: Worker resumed']);
  });
});

describe('group mentions', () => {
  it.each([
    ['no space after the name', '@李特助请看一下', ['李特助']],
    ['no space before the mention', '请@李特助 看一下', ['李特助']],
    ['full name with a space', '@Minecraft 资讯收集 开始', ['Minecraft 资讯收集']],
    ['name without its space', '@Minecraft资料归档 开始', ['Minecraft 资料归档']],
    ['a word only one member has', '@资讯收集 开始', ['Minecraft 资讯收集']],
    ['a word several members share', '@Minecraft 开始', []],
    ['a longer Latin name', '@Bot10 go', ['Bot10']],
    ['both, in the order of the text', '@Bot10 then @Bot1', ['Bot10', 'Bot1']],
    ['the same name twice', '@Bot1 and @Bot1', ['Bot1']],
    ['an e-mail address', 'write to me@bot1.com', []],
    ['a name without @', '李特助 已经完成', []],
  ])('%s', (_label, text, expected) => {
    const names = ['李特助', 'Minecraft 资讯收集', 'Minecraft 资料归档', 'Bot1', 'Bot10'];
    const members = names.map((name, i) => ({ id: `m-${i}`, name, isGroup: false }));
    const db = {
      getGroupMemberIds: () => members.map((m) => m.id),
      getAgentRecord: (id: string) => members.find((m) => m.id === id) ?? null,
    };
    const orchestrator = new GroupOrchestrator(db as never);
    const hits = orchestrator.extractFollowUpMentions({ id: 'g' } as never, 'user', text, 1);
    expect(hits.map((m) => m.name)).toEqual(expected);
  });
});
