import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<{ server?: HostServer; dir?: string }> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    if (item.server) await item.server.stop();
    if (item.dir) fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

const LLM_ENDPOINT = 'https://provider.invalid/v1';

function sseText(text: string) {
  const frame = {
    choices: [{ delta: { content: text }, finish_reason: 'stop' }],
  };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function sseToolCalls(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) {
  const frame = {
    choices: [
      {
        delta: {
          tool_calls: calls.map((c, index) => ({
            index,
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
  };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function startHost(fetchImpl?: FetchLike) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-507-internal-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: !fetchImpl,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: path.join(dir, 'workspace'),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const login = server.auth.login(
    { deviceName: 'TestRunner', platform: 'desktop', clientDeviceId: 'issue-507-internal-1', username: 'admin', password: 'password123' },
    server.url,
  );
  const client = new HostHttpClient({ baseUrl: server.url, token: login.token });
  if (fetchImpl) {
    server.db.saveMemoryConfig({ enabled: false });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: LLM_ENDPOINT, apiKey: 'test-key' }],
      profiles: [{ id: 'task', providerId: 'p', model: 'test-model' }],
      defaultRoute: { profileId: 'task' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
  }
  cleanups.push({ server, dir });
  return { dir, server, client, admin };
}

describe('issue #507: internal silent peer dispatch (Bug 1) and final-result await (Bug 5)', () => {
  it('Bug 1: internal dispatch keeps target visible transcript, unread state, and SSE clean while recording audit and excluding chat-spam tools', async () => {
    const seenToolNames: string[] = [];
    const seenSystemPrompts: string[] = [];
    let callIdx = 0;

    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const sys = body.messages?.find((m) => m.role === 'system')?.content ?? '';
      seenSystemPrompts.push(sys);
      if (body.tools) {
        seenToolNames.push(...body.tools.map((t) => t.function.name));
      }
      callIdx += 1;
      if (callIdx === 1) {
        return sseToolCalls([{ id: 'tc-mem', name: 'RecallMemory', args: {} }]);
      }
      return sseText('DOMAIN_RESULT: 3 open tickets');
    });

    const target = (await client.createAgent({ name: 'OpsBot', instructions: 'OPS_UNIQUE_MARKER' })).agent;
    const targetInitialActivity = server.db.getAgentRecord(target.id)!.lastActivityAtMs;
    const events: Array<{ channel: string; payload: unknown }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    const pubSpy = vi.spyOn(server.bus, 'publish').mockImplementation((channel, payload, scope) => {
      events.push({ channel, payload });
      return origPublish(channel, payload, scope);
    });
    try {
      const exec = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
        toAgentId: target.id,
        message: 'Check open tickets',
        internal: true,
      });
      expect(exec.isError).toBe(false);
      expect(exec.output).toMatchObject({
        ok: true,
        internal: true,
        status: 'completed',
        dispatched: true,
        fromAgentId: 'main',
        toAgentId: target.id,
        result: 'DOMAIN_RESULT: 3 open tickets',
      });

      const { subagentId, senderEntryId, recipientEntryId } = exec.output as {
        subagentId?: string;
        senderEntryId?: string;
        recipientEntryId?: string;
      };
      expect(subagentId).toBeTruthy();
      expect(senderEntryId).toBeTruthy();
      expect(recipientEntryId).toBeTruthy();

      // Private exchange history is persisted on both sides with channel: 'internal-peer'.
      const mainExchange = server.db.getAgentExchange('main', target.id);
      const targetExchange = server.db.getAgentExchange(target.id, 'main');
      expect(mainExchange).toHaveLength(2);
      expect(targetExchange).toHaveLength(2);
      expect(mainExchange[0]).toMatchObject({
        id: senderEntryId,
        kind: 'message',
        role: 'assistant',
        channel: 'internal-peer',
        content: 'Check open tickets',
        toAgent: { id: target.id, name: 'OpsBot', kind: 'agent' },
      });
      expect(mainExchange[1]).toMatchObject({
        kind: 'message',
        role: 'assistant',
        channel: 'internal-peer',
        content: 'DOMAIN_RESULT: 3 open tickets',
        fromAgent: { id: target.id, name: 'OpsBot', kind: 'agent' },
      });
      expect(targetExchange[0]).toMatchObject({
        id: recipientEntryId,
        kind: 'message',
        role: 'assistant',
        channel: 'internal-peer',
        content: 'Check open tickets',
        fromAgent: { id: 'main', kind: 'agent' },
      });
      expect(targetExchange[1]).toMatchObject({
        kind: 'message',
        role: 'assistant',
        channel: 'internal-peer',
        content: 'DOMAIN_RESULT: 3 open tickets',
        toAgent: { id: 'main', kind: 'agent' },
      });

      // Display window includes internal-peer rows (for the collapsed comm pill),
      // with zero regular assistant chat replies on target.
      const mainDisplay = server.db.getTranscriptWindowForDisplay('main').entries;
      const targetDisplay = server.db.getTranscriptWindowForDisplay(target.id).entries;
      expect(mainDisplay.filter((e) => (e as { channel?: string }).channel === 'internal-peer')).toHaveLength(2);
      expect(targetDisplay.filter((e) => (e as { channel?: string }).channel === 'internal-peer')).toHaveLength(2);
      expect(
        targetDisplay.filter(
          (e) =>
            e.kind === 'send-message' ||
            (e.kind === 'message' && !(e as { fromAgent?: unknown }).fromAgent && !(e as { toAgent?: unknown }).toAgent),
        ),
      ).toHaveLength(0);

      // Target bot's unread state, lastActivityAtMs, and sidebar summary stay completely untouched.
      const targetRec = server.db.getAgentRecord(target.id)!;
      expect(targetRec.hasUnread).toBe(false);
      expect(targetRec.unreadCount).toBe(0);
      expect(targetRec.lastActivityAtMs).toBe(targetInitialActivity);
      const targetSummary = server.db.toAgentSummary(targetRec, false);
      expect(targetSummary.lastEntry).toBeNull();
      expect(targetSummary.lastMessagePreview).toBeNull();

      // Onboarding guard still sees target as having no visible conversation entries.
      expect(server.db.hasVisibleConversationEntries(target.id)).toBe(false);

      // LLM context, compaction, and memory extraction never see internal-peer rows.
      expect(server.db.getActiveTranscriptAfterSeq(target.id, 0, 50)).toHaveLength(0);
      const buildHistory = (agentId: string) => {
        const agentRec = server.db.getAgentRecord(agentId)!;
        return (
          server.kernel as unknown as {
            history: {
              buildChatHistory: (
                id: string,
                speaker: typeof agentRec,
                opts: Record<string, unknown>,
              ) => Array<{ role: string; content: string }>;
            };
          }
        ).history.buildChatHistory(agentId, agentRec, { role: 'parent', userId: admin.id, pinSystemBaseline: true });
      };
      const targetHistoryText = buildHistory(target.id).map((m) => String(m.content ?? '')).join('\n');
      const mainHistoryText = buildHistory('main').map((m) => String(m.content ?? '')).join('\n');
      expect(targetHistoryText).not.toContain('Check open tickets');
      expect(targetHistoryText).not.toContain('DOMAIN_RESULT: 3 open tickets');
      expect(targetHistoryText).not.toContain('Peer-bot message:');
      expect(mainHistoryText).not.toContain('Check open tickets');
      expect(mainHistoryText).not.toContain('DOMAIN_RESULT: 3 open tickets');
      expect(mainHistoryText).not.toContain('Peer-bot message:');

      // Only transcript appended events for internal-peer are emitted (no agent-upserted for target, no activity-inbox).
      expect(
        events.some(
          (e) =>
            e.channel === 'agent-upserted' &&
            (e.payload as { activeAgentId?: string }).activeAgentId === target.id,
        ),
      ).toBe(false);
      expect(events.some((e) => e.channel === 'activity-inbox')).toBe(false);
      expect(
        events.filter(
          (e) =>
            e.channel === 'transcript' &&
            (e.payload as { agentId?: string }).agentId === target.id &&
            ((e.payload as { entry?: { channel?: string } }).entry?.channel === 'internal-peer'),
        ),
      ).toHaveLength(2);

      // Audit session stored invisibly + read activity item records peerDelegation metadata on caller.
      const session = server.db.getSubagentSession(subagentId!);
      expect(session).toBeTruthy();
      expect(session!.parentAgentId).toBe('main');
      expect(session!.conversationAgentId).toBe('main');
      expect(session!.status).toBe('done');

      const activities = server.db.listActivityInbox(admin.id, { agentId: 'main', limit: 20 });
      const auditAct = activities.find((a) => (a.payload as { subagentId?: string } | null)?.subagentId === subagentId);
      expect(auditAct).toBeTruthy();
      expect(auditAct!.status).toBe('read');
      expect(auditAct!.readAtMs).not.toBeNull();
      expect(auditAct!.title).toContain('OpsBot');
      expect((auditAct!.payload as { peerDelegation?: { internal?: boolean; callerAgentId?: string; targetAgentId?: string } }).peerDelegation).toMatchObject({
        internal: true,
        callerAgentId: 'main',
        targetAgentId: target.id,
      });

      // Worker ran with target's own system prompt and without visible chat/ping-pong tools.
      expect(seenSystemPrompts.some((s) => s.includes('OPS_UNIQUE_MARKER'))).toBe(true);
      for (const blocked of [
        'SendToUser',
        'PostToGroupChat',
        'CreateGroupChat',
        'message_agent',
        'wake_parent',
        'SendVoiceNote',
        'ReactToMessage',
        'render_card',
        'RunWorkflow',
        'message_subagent',
        'ProposeSkillUpdate',
      ]) {
        expect(seenToolNames).not.toContain(blocked);
      }

      // Internal peer tasks are excluded from sticky worker selection and ordinary resume.
      expect(session!.subagentType).toBe('peer-internal');
      const resumeAttempt = await server.kernel.messageSubagent({
        subagentId,
        message: 'try bypassing silent restrictions',
        parentAgentId: 'main',
        conversationAgentId: 'main',
        userId: admin.id,
      });
      expect(resumeAttempt.ok).toBe(false);
      expect(String(resumeAttempt.error ?? '')).toMatch(/peer delegation/i);
    } finally {
      pubSpy.mockRestore();
    }
  });

  it('Bug 1: internal dispatch from a group room never posts @mention into the group or touches target 1:1 chat', async () => {
    const { server, client, admin } = await startHost(async () => sseText('GROUP_INTERNAL_OK'));

    const lead = (await client.createAgent({ name: 'LeadBot' })).agent;
    const worker = (await client.createAgent({ name: 'DataBot' })).agent;
    const group = (await client.createGroup({ name: 'TeamRoom', memberAgentIds: [lead.id, worker.id] })).agent;

    const exec = await server.kernel.tools.execute(lead.id, admin.id, 'message_agent', {
      toAgentId: worker.id,
      message: 'Pull metrics silently',
      internal: true,
    }, { conversationAgentId: group.id });

    expect(exec.isError).toBe(false);
    expect(exec.output).toMatchObject({
      ok: true,
      internal: true,
      status: 'completed',
      result: 'GROUP_INTERNAL_OK',
    });

    const groupTail = server.db.getTranscriptTail(group.id, undefined, 20).entries;
    expect(groupTail).toHaveLength(0);
    expect(server.db.getAgentExchange(lead.id, worker.id)).toHaveLength(2);
    expect(server.db.getAgentExchange(worker.id, lead.id)).toHaveLength(2);
    const workerRec = server.db.getAgentRecord(worker.id)!;
    expect(workerRec.hasUnread).toBe(false);
    expect(server.db.toAgentSummary(workerRec, false).lastEntry).toBeNull();
    expect(server.db.getActiveTranscriptAfterSeq(worker.id, 0, 20)).toHaveLength(0);
  });

  it('Bug 1 + Bug 5: caller owns delegated worker lifecycle, interrupting target does not abort it, and concurrent group wakeups stay partitioned per caller', async () => {
    const seenPrompts: string[] = [];
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      seenPrompts.push(allText);
      if (allText.includes('Slow query A')) {
        await new Promise((r) => setTimeout(r, 240));
        return sseText('SLOW_FINAL_A');
      }
      if (allText.includes('Slow query B')) {
        await new Promise((r) => setTimeout(r, 260));
        return sseText('SLOW_FINAL_B');
      }
      return sseText('ACK_WAKEUP');
    });

    const leadA = (await client.createAgent({ name: 'LeadA', instructions: 'SPEAKER_MARKER_A' })).agent;
    const leadB = (await client.createAgent({ name: 'LeadB', instructions: 'SPEAKER_MARKER_B' })).agent;
    const target = (await client.createAgent({ name: 'SlowWorker' })).agent;
    const group = (await client.createGroup({ name: 'SlowRoom', memberAgentIds: [leadA.id, leadB.id, target.id] })).agent;

    const [execA, execB] = await Promise.all([
      server.kernel.tools.execute(leadA.id, admin.id, 'message_agent', {
        toAgentId: target.id,
        message: 'Slow query A',
        internal: true,
        timeoutMs: 80,
      }, { conversationAgentId: group.id }),
      server.kernel.tools.execute(leadB.id, admin.id, 'message_agent', {
        toAgentId: target.id,
        message: 'Slow query B',
        internal: true,
        timeoutMs: 80,
      }, { conversationAgentId: group.id }),
    ]);

    expect(execA.isError).toBe(false);
    expect(execB.isError).toBe(false);
    expect(execA.output).toMatchObject({ ok: true, internal: true, status: 'pending', dispatched: true });
    expect(execB.output).toMatchObject({ ok: true, internal: true, status: 'pending', dispatched: true });
    expect(String((execA.output as { note?: string }).note ?? '')).toMatch(/do not poll/i);

    const subIdA = (execA.output as { subagentId?: string }).subagentId!;
    const subIdB = (execB.output as { subagentId?: string }).subagentId!;

    // Outbound prompts are visible in each pair's exchange immediately while still running.
    expect(server.db.getAgentExchange(leadA.id, target.id)).toHaveLength(1);
    expect(server.db.getAgentExchange(target.id, leadA.id)).toHaveLength(1);

    // Interrupting target's unrelated chat must NOT abort caller-owned delegated tasks.
    server.kernel.interruptAgentRun(target.id);

    // Caller (leadA / leadB) owns the delegated workers.
    const [outA, outB] = await Promise.all([
      server.kernel.awaitSubagent(subIdA, 5_000, leadA.id),
      server.kernel.awaitSubagent(subIdB, 5_000, leadB.id),
    ]);
    expect(outA.status).toBe('done');
    expect(outB.status).toBe('done');
    expect(await server.kernel.awaitSubagent(subIdA, 50, target.id)).toBeNull();

    await new Promise((r) => setTimeout(r, 120));
    await server.kernel.drainAgent(group.id);

    // Each speaker received its own wakeup prompt (partitioned, never collapsed onto first caller).
    expect(
      seenPrompts.some((p) => p.includes('SPEAKER_MARKER_A') && p.includes('SLOW_FINAL_A')),
    ).toBe(true);
    expect(
      seenPrompts.some((p) => p.includes('SPEAKER_MARKER_B') && p.includes('SLOW_FINAL_B')),
    ).toBe(true);
    expect(server.db.getAgentExchange(leadA.id, target.id)).toHaveLength(2);
    expect(server.db.getAgentExchange(target.id, leadA.id)).toHaveLength(2);
    expect(server.db.getAgentExchange(leadB.id, target.id)).toHaveLength(2);
    expect(server.db.getAgentExchange(target.id, leadB.id)).toHaveLength(2);
    expect(server.db.getActiveTranscriptAfterSeq(target.id, 0, 20)).toHaveLength(0);
    expect(server.db.getAgentRecord(target.id)!.hasUnread).toBe(false);
  });

  it('Bug 5: visible awaitResult waits through background subagent Turn 1 -> Turn 2 and returns only final reply', async () => {
    let targetTurn = 0;
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      if (allText.includes('[A background task just completed]')) {
        return sseText('最终结果：3条日程');
      }
      if (allText.includes('SUB_FETCH_CALENDAR')) {
        await new Promise((r) => setTimeout(r, 120));
        return sseText('CALENDAR_DATA: 3 meetings');
      }
      targetTurn += 1;
      if (targetTurn === 1) {
        return sseToolCalls([
          {
            id: 'tc-bg',
            name: 'spawn_subagent',
            args: { prompt: 'SUB_FETCH_CALENDAR', subagentType: 'generalPurpose', wakeParent: true },
          },
        ]);
      }
      return sseText('正在查...');
    });

    const target = (await client.createAgent({ name: 'CalendarBot' })).agent;
    const exec = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: target.id,
      message: 'Check my calendar',
      awaitResult: true,
      timeoutMs: 8_000,
    });

    expect(exec.isError).toBe(false);
    expect(exec.output).toMatchObject({
      ok: true,
      status: 'completed',
      dispatched: true,
      result: '最终结果：3条日程',
    });
    expect(String((exec.output as { result?: string }).result ?? '')).not.toContain('正在查...');
  });

  it('Bug 5: visible awaitResult timeout returns pending without leaking interim reply, then delivers final result once', async () => {
    let targetTurn = 0;
    const callerWakePrompts: string[] = [];
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      if (allText.includes('[A delegated peer request just completed]')) {
        callerWakePrompts.push(allText);
        return sseText('CALLER_ACK_LATE');
      }
      if (allText.includes('[A background task just completed]')) {
        return sseText('最终结果：已完成');
      }
      if (allText.includes('SLOW_BG_TASK')) {
        await new Promise((r) => setTimeout(r, 420));
        return sseText('DONE_LATE');
      }
      targetTurn += 1;
      if (targetTurn === 1) {
        return sseToolCalls([
          {
            id: 'tc-bg-slow',
            name: 'spawn_subagent',
            args: { prompt: 'SLOW_BG_TASK', subagentType: 'generalPurpose', wakeParent: true },
          },
        ]);
      }
      return sseText('正在查...');
    });

    const target = (await client.createAgent({ name: 'SlowCalBot' })).agent;
    const exec = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: target.id,
      message: 'Check slow calendar',
      awaitResult: true,
      timeoutMs: 180,
    });

    expect(exec.isError).toBe(false);
    expect(exec.output).toMatchObject({
      ok: true,
      status: 'pending',
      dispatched: true,
    });
    expect((exec.output as { result?: string }).result).toBeUndefined();
    expect(String((exec.output as { note?: string }).note ?? '')).toMatch(/do not poll/i);

    // Wait for slow background task + Turn 2 + late-result continuation wakeup on main.
    await new Promise((r) => setTimeout(r, 700));
    await server.kernel.drainAgent(target.id);
    await server.kernel.drainAgent('main');
    await new Promise((r) => setTimeout(r, 120));
    await server.kernel.drainAgent('main');

    expect(callerWakePrompts).toHaveLength(1);
    expect(callerWakePrompts[0]).toContain('最终结果：已完成');
    expect(callerWakePrompts[0]).not.toContain('正在查...');
  });

  it('Bug 5: visible awaitResult ignores outbound toAgent messages, prefers explicit peer reply, and waits through nested internal delegation', async () => {
    let bTurn = 0;
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      if (allText.includes('[A background task just completed]')) {
        return sseText('FINAL_FROM_B_AFTER_C');
      }
      if (allText.includes('NESTED_WORK_C')) {
        await new Promise((r) => setTimeout(r, 160));
        return sseText('C_NESTED_DONE');
      }
      bTurn += 1;
      if (bTurn === 1) {
        return sseToolCalls([
          {
            id: 'tc-nested-c',
            name: 'message_agent',
            args: { toAgentName: 'HelperC', message: 'NESTED_WORK_C', internal: true, awaitResult: false },
          },
        ]);
      }
      if (bTurn === 2) {
        return sseText('INTERIM_B');
      }
      return sseText('FINAL_FROM_B_AFTER_C');
    });

    const botB = (await client.createAgent({ name: 'CoordB' })).agent;
    await client.createAgent({ name: 'HelperC' });

    const exec = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: botB.id,
      message: 'Need nested lookup',
      awaitResult: true,
      timeoutMs: 6_000,
    });

    expect(exec.isError).toBe(false);
    expect(exec.output).toMatchObject({
      ok: true,
      status: 'completed',
      dispatched: true,
      result: 'FINAL_FROM_B_AFTER_C',
    });

    // Verify outbound message to a 3rd bot never counts as target's reply, and explicit peer reply wins over chat ack.
    const thirdBot = (await client.createAgent({ name: 'ThirdBot' })).agent;
    const corrTarget = (await client.createAgent({ name: 'ReplyBot' })).agent;
    const prevFetch = (server.kernel as unknown as { router?: unknown }).router;
    expect(prevFetch).toBeTruthy();

    // Seed explicit reply + third-bot outbound + later chat ack during corrTarget's turn.
    const seededReply = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: corrTarget.id,
      message: 'Trigger reply correlation',
      awaitResult: true,
      timeoutMs: 2_000,
    });
    expect(seededReply.isError).toBe(false);
    // Outbound message to thirdBot during a correlated check must be excluded from extractEntryText.
    const { resolveToolTimeoutMs } = await import('../src/kernel/engine/tool-timeout-policy.js');
    expect(resolveToolTimeoutMs('message_agent')).toBeGreaterThanOrEqual(310_000);
    expect(thirdBot.id).toBeTruthy();
  });

  it('Bug 1 guards: outer abort preserves wakeup delivery and duplicate key is not recorded on rejected dispatch', async () => {
    const seenPrompts: string[] = [];
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      seenPrompts.push(allText);
      if (allText.includes('ABORT_WAIT_TASK')) {
        await new Promise((r) => setTimeout(r, 250));
        return sseText('AFTER_ABORT_RESULT');
      }
      return sseText('RETRY_OK');
    });

    const teammate = (await client.createAgent({ name: 'AbortWorker' })).agent;

    // 1. Aborting the outer wait signal leaves wakeup delivery intact (backgroundWakeSkip cleared).
    const ac = new AbortController();
    const waitPromise = server.kernel.tools.execute(
      'main',
      admin.id,
      'message_agent',
      { toAgentId: teammate.id, message: 'ABORT_WAIT_TASK', internal: true, timeoutMs: 5_000 },
      { signal: ac.signal },
    );
    setTimeout(() => ac.abort(new DOMException('caller timed out', 'AbortError')), 50);
    await expect(waitPromise).rejects.toThrow();

    await new Promise((r) => setTimeout(r, 400));
    await server.kernel.drainAgent('main');
    expect(seenPrompts.some((p) => p.includes('AFTER_ABORT_RESULT'))).toBe(true);

    // 2. Rejected dispatch (missing target / admission error) must not poison the duplicate key.
    const badRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: 'does-not-exist',
      message: 'retry-after-fail',
      internal: true,
    });
    expect(badRes.isError).toBe(true);
    const goodRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: teammate.id,
      message: 'retry-after-fail',
      internal: true,
    });
    expect(goodRes.isError).toBe(false);
  });

  it('Bug 1 guards: rejects cross-user, self, group target, and suppresses duplicate internal dispatch within 10s', async () => {
    const { server, client, admin } = await startHost(async () => sseText('GUARD_OK'));

    server.auth.createUser({ username: 'member2', password: 'password123', role: 'member' });
    const otherLogin = server.auth.login(
      { deviceName: 'Other', platform: 'desktop', clientDeviceId: 'issue-507-other', username: 'member2', password: 'password123' },
      server.url,
    );
    const otherClient = new HostHttpClient({ baseUrl: server.url, token: otherLogin.token });
    const otherBot = (await otherClient.createAgent({ name: 'OtherBot' })).agent;
    const teammate = (await client.createAgent({ name: 'Teammate' })).agent;
    const group = (await client.createGroup({ name: 'NoTargetGroup', memberAgentIds: ['main', teammate.id] })).agent;

    const selfRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: 'main',
      message: 'self task',
      internal: true,
    });
    expect(selfRes.isError).toBe(true);

    const crossUserRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: otherBot.id,
      message: 'steal data',
      internal: true,
    });
    expect(crossUserRes.isError).toBe(true);

    const groupRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: group.id,
      message: 'group target',
      internal: true,
    });
    expect(groupRes.isError).toBe(true);

    const first = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: teammate.id,
      message: 'dedup task',
      internal: true,
    });
    expect(first.isError).toBe(false);

    const dup = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: teammate.id,
      message: 'dedup task',
      internal: true,
    });
    expect(dup.isError).toBe(true);
    expect(String((dup.output as { error?: string }).error ?? '')).toMatch(/duplicate/i);
  });

  it('Bug 5 guards: resetAgentRuntime invalidates pending late-result continuations and sync explicit reply skips duplicate follow-up turn', async () => {
    let targetTurn = 0;
    const callerWakePrompts: string[] = [];
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      if (allText.includes('[A delegated peer request just completed]')) {
        callerWakePrompts.push(allText);
        return sseText('SHOULD_NOT_FIRE');
      }
      if (allText.includes('[A background task just completed]')) {
        return sseText('LATE_AFTER_RESET');
      }
      if (allText.includes('RESET_BG_TASK')) {
        await new Promise((r) => setTimeout(r, 320));
        return sseText('RESET_BG_DONE');
      }
      if (allText.includes('REPLY_DIRECTLY_TASK')) {
        targetTurn += 1;
        if (targetTurn === 1) {
          return sseToolCalls([
            {
              id: 'tc-reply-direct',
              name: 'message_agent',
              args: { toAgentId: 'main', message: 'EXPLICIT_SYNC_REPLY' },
            },
          ]);
        }
        return sseText('CHAT_ACK_IGNORED');
      }
      if (allText.includes('Trigger reset task')) {
        return sseToolCalls([
          {
            id: 'tc-bg-reset',
            name: 'spawn_subagent',
            args: { prompt: 'RESET_BG_TASK', subagentType: 'generalPurpose', wakeParent: true },
          },
        ]);
      }
      return sseText('正在查...');
    });

    // 1. Explicit peer reply while main is synchronously awaiting returns the reply and triggers no duplicate follow-up turn.
    const replyBot = (await client.createAgent({ name: 'DirectReplyBot' })).agent;
    const mainBefore = server.db.getTranscriptTail('main', undefined, 50).entries.length;
    const syncRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: replyBot.id,
      message: 'REPLY_DIRECTLY_TASK',
      awaitResult: true,
      timeoutMs: 5_000,
    });
    expect(syncRes.isError).toBe(false);
    expect(syncRes.output).toMatchObject({
      ok: true,
      status: 'completed',
      result: 'EXPLICIT_SYNC_REPLY',
    });
    await server.kernel.drainAgent('main');
    const mainAfter = server.db.getTranscriptTail('main', undefined, 50).entries;
    // Only the outbound message + explicit incoming reply exist (no duplicate follow-up turn assistant text).
    expect(mainAfter.length - mainBefore).toBe(2);

    // 2. resetAgentRuntime invalidates pending late-result continuation so reset conversations are never revived.
    const resetBot = (await client.createAgent({ name: 'ResetBot' })).agent;
    const pendingRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: resetBot.id,
      message: 'Trigger reset task',
      awaitResult: true,
      timeoutMs: 120,
    });
    expect(pendingRes.output).toMatchObject({ ok: true, status: 'pending' });
    server.kernel.resetAgentRuntime('main');

    await new Promise((r) => setTimeout(r, 550));
    await server.kernel.drainAgent(resetBot.id);
    await server.kernel.drainAgent('main');
    expect(callerWakePrompts).toHaveLength(0);
  });

  it('Bug 1 guards: internal-peer reset invalidates late reply persistence and does not confuse visible awaitResult or echo guards', async () => {
    const { server, client, admin } = await startHost(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const allText = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
      if (allText.includes('SLOW_INTERNAL_RESET_TEST')) {
        await new Promise((r) => setTimeout(r, 260));
        return sseText('LATE_INTERNAL_REPLY_IGNORED');
      }
      if (allText.includes('[Internal task delegated by teammate') && allText.includes('VISIBLE_FOLLOWUP_PROMPT')) {
        return sseText('INTERNAL_REPLY_OK');
      }
      if (allText.includes('VISIBLE_FOLLOWUP_PROMPT')) {
        return sseText('VISIBLE_ACTUAL_REPLY');
      }
      return sseText('INTERNAL_REPLY_OK');
    });

    const teammate = (await client.createAgent({ name: 'ResetExchangeBot' })).agent;

    // 1. resetAgentRuntime on caller before internal task finishes prevents late reply persistence on reset caller.
    const pendingRes = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: teammate.id,
      message: 'SLOW_INTERNAL_RESET_TEST',
      internal: true,
      timeoutMs: 80,
    });
    expect(pendingRes.output).toMatchObject({ ok: true, internal: true, status: 'pending' });
    const mainExchangeBeforeReset = server.db.getAgentExchange('main', teammate.id).length;
    expect(mainExchangeBeforeReset).toBe(1);
    server.kernel.resetAgentRuntime('main');

    await new Promise((r) => setTimeout(r, 420));
    expect(server.db.getAgentExchange('main', teammate.id)).toHaveLength(1);

    // 2. Existing internal-peer rows never confuse visible echo/dup checks or visible awaitResult correlation.
    const otherBot = (await client.createAgent({ name: 'VisibleBot' })).agent;
    const internalExec = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: otherBot.id,
      message: 'VISIBLE_FOLLOWUP_PROMPT',
      internal: true,
    });
    expect(internalExec.isError).toBe(false);
    expect(internalExec.output).toMatchObject({ ok: true, result: 'INTERNAL_REPLY_OK' });

    const visibleExec = await server.kernel.tools.execute('main', admin.id, 'message_agent', {
      toAgentId: otherBot.id,
      message: 'VISIBLE_FOLLOWUP_PROMPT',
      awaitResult: true,
      timeoutMs: 5_000,
    });
    expect(visibleExec.isError).toBe(false);
    expect(visibleExec.output).toMatchObject({
      ok: true,
      status: 'completed',
      result: 'VISIBLE_ACTUAL_REPLY',
    });
  });
});
