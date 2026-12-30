import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import type { ChatMessage, StreamEvent, ToolCall } from '../src/kernel/providers/types.js';
import {
  buildStepZeroKickoffReinforcement,
  detectRecentSilentToolContagion,
  isExactConstrainedReplyPrompt,
  isLongTaskToolName,
  TurnDelivery,
} from '../src/kernel/turn-delivery.js';
import { createInFlightKickoffGuard } from '../src/kernel/turn-kickoff.js';
import { createStepStream } from '../src/kernel/turn-stream.js';
import { TurnStateHandle } from '../src/kernel/engine/index.js';
import { isContextReminder } from '../src/kernel/context-planner.js';
import { parseRokbotTurn } from '../benchmarks/competitor/rokbot.js';

const cleanups: Array<() => Promise<void>> = [];

function makeTestServer(fetchImpl?: typeof fetch) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-kickoff-test-'));
  const workspace = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'alpha');
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: !fetchImpl,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: workspace,
    hostBoxWorkspaceIsolation: 'shared',
    hostBoxFullFs: false,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'test-password' });
  const speaker = server.db.getAgentRecord('main')!;
  return { server, userId, speaker, dataDir, workspace };
}

function makeToolCall(name: string, id = `tc-${name}`, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

describe('prompt parity for response_pacing', () => {
  it('includes pre-tool kickoff guidance in both EN and ZH response_pacing sections', () => {
    const { server, speaker, userId } = makeTestServer();
    for (const locale of ['en', 'zh'] as const) {
      const assembled = server.kernel.prompts.assemble({
        role: 'parent',
        locale,
        speaker,
        conversation: speaker,
        userId,
        boxMode: 'host',
        boxWorkspaceRoot: '/projects/demo',
        boxGuiAvailable: false,
        cuaAvailable: false,
      });
      const section = assembled.sections.find((s) => s.key === 'response_pacing');
      expect(section, `${locale} response_pacing missing`).toBeTruthy();
      if (locale === 'en') {
        expect(section!.content).toContain('lead with one brief phrase before your first tool call');
      } else {
        expect(section!.content).toContain('需调工具时仍先用一句话说明正在处理');
      }
    }
  });
});

describe('detectRecentSilentToolContagion & step-0 reinforcement', () => {
  const silentTurn = (userText: string, toolName = 'box_exec'): ChatMessage[] => [
    { role: 'user', content: userText },
    { role: 'assistant', content: '', toolCalls: [makeToolCall(toolName, `id-${toolName}`)] },
    { role: 'tool', toolCallId: `id-${toolName}`, name: toolName, content: '{"ok":true}' },
    { role: 'assistant', content: 'Done.' },
  ];

  const speakingTurn = (userText: string, toolName = 'box_exec'): ChatMessage[] => [
    { role: 'user', content: userText },
    { role: 'assistant', content: '我来看看。', toolCalls: [makeToolCall(toolName, `id-s-${toolName}`)] },
    { role: 'tool', toolCallId: `id-s-${toolName}`, name: toolName, content: '{"ok":true}' },
    { role: 'assistant', content: '查好了。' },
  ];

  it('does not trigger on 0 or 1 ordinary silent tool turn in short context', () => {
    expect(detectRecentSilentToolContagion([{ role: 'user', content: 'hi' }]).shouldReinforce).toBe(false);
    const msgs: ChatMessage[] = [...silentTurn('check a'), { role: 'user', content: 'check b' }];
    expect(detectRecentSilentToolContagion(msgs, { estimatedTokens: 20_000 }).shouldReinforce).toBe(false);
  });

  it('triggers on silent_streak when >=2 of last 3 tool turns started silently', () => {
    const msgs: ChatMessage[] = [
      ...silentTurn('check 1'),
      ...silentTurn('check 2'),
      { role: 'user', content: 'check 3' },
    ];
    expect(detectRecentSilentToolContagion(msgs, { estimatedTokens: 20_000 })).toEqual({
      shouldReinforce: true,
      reason: 'silent_streak',
    });
  });

  it('triggers on routine_send_to_user for SendToUser or standalone time anchor', () => {
    const msgsSend: ChatMessage[] = [
      ...silentTurn('routine', 'SendToUser'),
      { role: 'user', content: '帮我查一下日志' },
    ];
    expect(detectRecentSilentToolContagion(msgsSend)).toEqual({
      shouldReinforce: true,
      reason: 'routine_send_to_user',
    });

    const msgsAnchor: ChatMessage[] = [
      { role: 'user', content: '<system-reminder>Prior assistant turn below started at 2026-12-30 12:00 (Asia/Shanghai).</system-reminder>' },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_exec')] },
      { role: 'tool', toolCallId: 'tc-box_exec', name: 'box_exec', content: '{}' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: '查一下状态' },
    ];
    expect(detectRecentSilentToolContagion(msgsAnchor)).toEqual({
      shouldReinforce: true,
      reason: 'routine_send_to_user',
    });
  });

  it('triggers on long_context_silent_tail at >= 100K tokens', () => {
    const msgs: ChatMessage[] = [...silentTurn('check a'), { role: 'user', content: 'check b' }];
    expect(detectRecentSilentToolContagion(msgs, { estimatedTokens: 100_000 })).toEqual({
      shouldReinforce: true,
      reason: 'long_context_silent_tail',
    });
  });

  it('does not trigger when previous turn spoke pre-tool or was pure text', () => {
    const msgsSpoke: ChatMessage[] = [
      ...silentTurn('check 1'),
      ...silentTurn('check 2'),
      ...speakingTurn('check 3'),
      { role: 'user', content: 'check 4' },
    ];
    expect(detectRecentSilentToolContagion(msgsSpoke, { estimatedTokens: 200_000 }).shouldReinforce).toBe(false);

    const msgsPureText: ChatMessage[] = [
      ...silentTurn('check 1'),
      ...silentTurn('check 2'),
      { role: 'user', content: 'thanks' },
      { role: 'assistant', content: 'You are welcome!' },
      { role: 'user', content: 'next question' },
    ];
    expect(detectRecentSilentToolContagion(msgsPureText, { estimatedTokens: 200_000 }).shouldReinforce).toBe(false);
  });

  it('does not repeat reinforcement when already present in the last 6 messages', () => {
    const msgs: ChatMessage[] = [
      ...silentTurn('check 1'),
      ...silentTurn('check 2'),
      buildStepZeroKickoffReinforcement('帮我查'),
      { role: 'user', content: '帮我查' },
    ];
    expect(isContextReminder(msgs[msgs.length - 2]!)).toBe(true);
    expect(detectRecentSilentToolContagion(msgs).shouldReinforce).toBe(false);
  });
});

describe('TurnDelivery.remindProgress escalation & expanded long-task tools', () => {
  it('recognizes newly added blocking/delegation/plugin tools', () => {
    for (const name of [
      'message_agent',
      'Task',
      'spawn_subagent',
      'await_subagent',
      'message_subagent',
      'DispatchWorkerTask',
      'ReadBackgroundJob',
      'CheckWorkerStatus',
      'UpdateRoutine',
      'CreateRoutine',
      'doc_extract_text',
      'render_pdf',
      'TranscribeAudio',
      'plugin_agy_remote_read_conversation',
    ]) {
      expect(isLongTaskToolName(name), `${name} should be long-task`).toBe(true);
    }
    expect(isLongTaskToolName('box_read_file')).toBe(false);
  });

  it('respects 3s threshold for step-0 box_exec and nudges immediately for plugin/routine/message_agent', () => {
    const td = new TurnDelivery({} as any, 'main', false);
    const nudges: ChatMessage[] = [];
    const ts = new TurnStateHandle({ maxSteps: 20 });
    ts.stepIndex = 0;

    // Fast box_exec (<3s) -> 0 nudges
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '查一下');
    expect(nudges).toHaveLength(0);

    // plugin tool on step 0 -> immediate localized ZH nudge #1
    td.remindProgress([makeToolCall('plugin_agy_remote_read_conversation')], ts, undefined, () => false, (m) => nudges.push(m), '查一下进度');
    expect(nudges).toHaveLength(1);
    expect(String(nudges[0]!.content)).toContain('你已开始执行工具');

    // Step-0 box_exec >= 3s -> immediate EN nudge #1
    const td2 = new TurnDelivery({} as any, 'main', false);
    const nudges2: ChatMessage[] = [];
    (td2 as any).turnStartMs = Date.now() - 3_500;
    td2.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges2.push(m), 'Check logs');
    expect(nudges2).toHaveLength(1);
    expect(String(nudges2[0]!.content)).toContain('longer task without any user-visible reply');
  });

  it('escalates nudges #1 -> #2 -> #3 across silent multi-step loops and tightens periodic updates to 45s / 8 steps', () => {
    const td = new TurnDelivery({} as any, 'main', false);
    const nudges: ChatMessage[] = [];
    const ts = new TurnStateHandle({ maxSteps: 30 });
    (td as any).turnStartMs = Date.now() - 5_000;

    // Step 0 -> Nudge #1
    ts.stepIndex = 0;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    expect(nudges).toHaveLength(1);
    expect(String(nudges[0]!.content)).toContain('你已开始执行工具');

    // Step 1 -> not yet (stepsSinceVisible=1)
    ts.stepIndex = 1;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    expect(nudges).toHaveLength(1);

    // Step 2 -> Nudge #2 (stepsSinceVisible=2)
    ts.stepIndex = 2;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    expect(nudges).toHaveLength(2);
    expect(String(nudges[1]!.content)).toContain('已连续多步静默执行');

    // Step 5 -> Nudge #3 (stepsSinceVisible=3)
    ts.stepIndex = 3;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    ts.stepIndex = 4;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    ts.stepIndex = 5;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    expect(nudges).toHaveLength(3);
    expect(String(nudges[2]!.content)).toContain('用户等待已久仍未看到任何回复');

    // Mark visible -> periodic nudge fires at 8 steps (not waiting for 10)
    td.recordVisibleReply();
    for (let s = 6; s < 14; s++) {
      ts.stepIndex = s;
      td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    }
    expect(nudges).toHaveLength(4);
    expect(String(nudges[3]!.content)).toContain('定期进度同步');
  });

  it('suppresses nudges on exact/JSON-only prompts, hidden turns, onboarding, and automation', () => {
    expect(isExactConstrainedReplyPrompt('Only output valid JSON.')).toBe(true);
    expect(isExactConstrainedReplyPrompt('请帮我查看日志文件')).toBe(false);
    const ts = new TurnStateHandle({ maxSteps: 20 });
    ts.stepIndex = 3;
    for (const [opts, prompt] of [
      [undefined, 'Return a JSON object only.'],
      [{ hiddenPrompt: 'wake' }, 'Check status'],
      [{ isOnboarding: true }, 'Welcome'],
      [{ role: 'automation' as const }, 'Check status'],
    ] as const) {
      const td = new TurnDelivery({} as any, 'main', false);
      const nudges: ChatMessage[] = [];
      td.remindProgress([makeToolCall('message_agent')], ts, opts, () => false, (m) => nudges.push(m), prompt);
      expect(nudges).toHaveLength(0);
    }
  });
});

describe('createStepStream fallback flush on tool-call event', () => {
  it('flushes pre-tool visible text on tool-call even if onToolCallStart never fired', () => {
    const { server, speaker, userId } = makeTestServer();
    const published: Array<{ channel: string; payload: any }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      published.push({ channel: ch, payload });
      return origPublish(ch, payload, aud);
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const abort = new AbortController();
    const stream = createStepStream(
      { db: server.db, bus: server.bus, turnSteer: server.kernel.turnSteer, results: (server.kernel as any).results },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-flush-test',
        isGroup: false,
        delivery,
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        verifyingReply: false,
        stepSignal: abort.signal,
        stepAbort: abort,
        stepTools: { prefetch: vi.fn(), discardAll: vi.fn() } as any,
        steerHandle: null,
      },
    );
    const cand = {
      providerId: 'p',
      profileId: 'prof',
      model: 'm',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: { apiFormat: 'openai', kind: 'openai' },
    } as any;
    stream.accept({ type: 'text', delta: '我先查一下文件。' } as Exclude<StreamEvent, { type: 'usage' }>, cand);
    expect(published.filter((p) => p.channel === 'transcript' && p.payload.entry?.kind === 'send-message')).toHaveLength(0);

    // Emit complete tool-call WITHOUT calling onToolCallStart first
    stream.accept(
      { type: 'tool-call', call: makeToolCall('box_read_file', 'tc-1', { path: 'a.txt' }) },
      cand,
    );
    const sent = published.filter((p) => p.channel === 'transcript' && p.payload.entry?.kind === 'send-message');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.entry.message.content).toBe('我先查一下文件。');
    expect(delivery.visible).toBe(true);
    stream.dispose(false);
  });
});

describe('createInFlightKickoffGuard', () => {
  it('cancels timer when fast tool finishes before threshold', async () => {
    const { server, speaker, userId } = makeTestServer();
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push(payload);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-fast',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查一下日志',
        blockingToolWaitMs: 80,
        turnSilenceThresholdMs: 120,
      },
    );
    const cancel = guard.armForToolBatch([makeToolCall('box_exec', 'tc-1', { command: 'ls' })]);
    await new Promise((r) => setTimeout(r, 20));
    cancel();
    await new Promise((r) => setTimeout(r, 150));
    expect(appended).toHaveLength(0);
    expect(delivery.visible).toBe(false);
    guard.dispose();
  });

  it('emits a sidecar kickoff bubble on slow blocking tool and marks delivery visible', async () => {
    const fetchMock = vi.fn(async () => {
      const frame = { choices: [{ delta: { content: '我先帮你看下日志状态，稍等。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 12 } };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push((payload as any).entry);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-slow',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查一下日志',
        blockingToolWaitMs: 30,
        turnSilenceThresholdMs: 40,
        sidecarTimeoutMs: 1_000,
      },
    );
    const cancel = guard.armForToolBatch([makeToolCall('box_exec', 'tc-1', { command: 'tail -n 50 app.log' })]);
    await new Promise((r) => setTimeout(r, 180));
    cancel();
    guard.dispose();
    expect(appended).toHaveLength(1);
    expect(appended[0].id).toMatch(/^kickoff-/);
    expect(appended[0].syntheticFallback).toBeUndefined();
    expect(appended[0].message.content).toBe('我先帮你看下日志状态，稍等。');
    expect(delivery.visible).toBe(true);
    expect(delivery.inFlightKickoffSent).toBe(true);
  });

  it('aborts in-flight sidecar if main model becomes visible first', async () => {
    let sawAbort = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
      throw new Error('unreachable');
    });
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push(payload);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-race',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查一下',
        blockingToolWaitMs: 20,
        turnSilenceThresholdMs: 20,
        sidecarTimeoutMs: 2_000,
      },
    );
    guard.armForToolBatch([makeToolCall('box_exec', 'tc-1', { command: 'sleep 1' })]);
    await new Promise((r) => setTimeout(r, 50));
    delivery.recordVisibleReply();
    await new Promise((r) => setTimeout(r, 80));
    guard.dispose();
    expect(sawAbort).toBe(true);
    expect(appended).toHaveLength(0);
    expect(delivery.inFlightKickoffSent).toBe(false);
  });

  it('falls back to clean semantic sentence with syntheticFallback:true when sidecar fails and excludes it from competitor TTFT', async () => {
    const fetchMock = vi.fn(async () => new Response('error', { status: 500 }));
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push((payload as any).entry);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-fb',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我联系 teammate',
        blockingToolWaitMs: 20,
        turnSilenceThresholdMs: 20,
        sidecarTimeoutMs: 500,
      },
    );
    guard.armForToolBatch([makeToolCall('message_agent', 'tc-1', { message: 'hello' })]);
    await new Promise((r) => setTimeout(r, 150));
    guard.dispose();
    expect(appended).toHaveLength(1);
    expect(appended[0].syntheticFallback).toBe(true);
    expect(appended[0].message.content).toContain('收到，我正在');
    expect(appended[0].message.content).not.toContain('message_agent');

    // Verify competitor parser ignores syntheticFallback entries for TTFT and answer text
    const parsed = parseRokbotTurn({
      agentId: 'main',
      startedAtMs: 0,
      endedAtMs: 5000,
      events: [
        { atMs: 500, channel: 'transcript', payload: { agentId: 'main', entry: appended[0] } },
        { atMs: 4000, channel: 'transcript', payload: { agentId: 'main', entry: { kind: 'send-message', id: 'reply-real', message: { type: 'text', content: 'Real answer' } } } },
        { atMs: 4500, channel: 'transcript', payload: { agentId: 'main', entry: { kind: 'turn-ended', status: 'completed' } } },
      ],
    });
    expect(parsed.ttftMs).toBe(4000);
    expect(parsed.text).toBe('Real answer');
  });

  it('triggers on multi-step stepIndex >= 2 when elapsed >= threshold and skips exact/hidden/automation/SendToUser', async () => {
    const fetchMock = vi.fn(async () => new Response('err', { status: 500 }));
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push(payload);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-multi',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我多步排查',
        multiStepSilenceThresholdMs: 20,
      },
    );
    (delivery as any).turnStartMs = Date.now() - 100;
    guard.maybeTriggerForMultiStep(2, [makeToolCall('box_exec', 'tc-1', { command: 'ls' })]);
    await new Promise((r) => setTimeout(r, 120));
    guard.dispose();
    expect(appended).toHaveLength(1);

    // Skipped cases
    for (const cfg of [
      { isHiddenTurn: true, prompt: 'check', tools: [makeToolCall('box_exec')] },
      { isHiddenTurn: false, turnOpts: { role: 'automation' as const }, prompt: 'check', tools: [makeToolCall('box_exec')] },
      { isHiddenTurn: false, prompt: 'Only output valid JSON.', tools: [makeToolCall('box_exec')] },
      { isHiddenTurn: false, prompt: 'check', tools: [makeToolCall('SendToUser')] },
    ]) {
      const d = new TurnDelivery(server.kernel.turns, speaker.id, false);
      const g = createInFlightKickoffGuard(
        { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
        {
          conversation: speaker,
          speaker,
          userId,
          requestId: 'req-skip',
          isGroup: false,
          isHiddenTurn: cfg.isHiddenTurn,
          turnOpts: (cfg as any).turnOpts,
          turnSignal: ac.signal,
          delivery: d,
          getUserPrompt: () => cfg.prompt,
          blockingToolWaitMs: 10,
          turnSilenceThresholdMs: 10,
        },
      );
      g.armForToolBatch(cfg.tools);
      await new Promise((r) => setTimeout(r, 50));
      g.dispose();
      expect(d.inFlightKickoffSent).toBe(false);
    }
  });
});

describe('end-to-end KV cache continuity with kickoff- entries and Step-0 reinforcement', () => {
  it('excludes kickoff- from model history without breaking tool batching and preserves exact prefix match', async () => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }> }> = [];
    const endpoint = 'https://provider.invalid/v1';
    const { server, userId } = makeTestServer(async (url, init) => {
      if (url !== endpoint + '/chat/completions') return new Response('', { status: 404 });
      const body = JSON.parse(String(init?.body));
      const idx = requests.length;
      requests.push(body);
      const toolStep = (name: string, args: Record<string, unknown>, id: string) => ({
        tool_calls: [{ id, type: 'function', index: 0, function: { name, arguments: JSON.stringify(args) } }],
      });
      let delta: Record<string, unknown>;
      if (idx === 0) delta = toolStep('box_read_file', { path: 'a.txt' }, 'r1');
      else if (idx === 1) delta = { content: 'Done 1.' };
      else if (idx === 2) delta = toolStep('box_read_file', { path: 'a.txt' }, 'r2');
      else if (idx === 3) delta = { content: 'Done 2.' };
      else delta = { content: 'Done 3.' };
      const frame = {
        choices: [{ delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 4000, completion_tokens: 15, prompt_cache_hit_tokens: idx === 0 ? 0 : 3800 },
      };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    server.db.saveMemoryConfig({ enabled: false });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: endpoint, apiKey: 'placeholder' }],
      profiles: [{ id: 'task', providerId: 'p', model: 'test-model' }],
      defaultRoute: { profileId: 'task' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'deny',
      tools: { box_read_file: 'allow' },
    });

    const ask = async (prompt: string) => {
      server.kernel.sendPrompt({ agentId: 'main', userId, prompt, clientNonce: prompt });
      await server.kernel.drainAgent('main');
    };

    // Turn 1 & Turn 2: two silent tool turns
    await ask('Read a first time.');
    // Inject a kickoff- entry inside Turn 1's history right before next turn to verify chat-history skips it cleanly
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'kickoff-mid-batch',
      requestId: 'req-fake',
      streaming: false,
      message: { type: 'text', content: '正在读取文件…' },
      timestampMs: Date.now(),
    });
    await ask('Read a second time.');

    // Turn 3: after 2 silent tool turns, Step-0 anti-contagion reminder should be inserted right BEFORE user message
    await ask('Summarize alpha.');
    const turn3Req = requests[4]!;
    expect(String(turn3Req.messages.at(-1)?.content)).toContain('Summarize alpha.');
    expect(String(turn3Req.messages.at(-2)?.content)).toContain('Interactive user turn (not a silent routine).');
    expect(JSON.stringify(turn3Req.messages)).not.toContain('正在读取文件…');

    // Turn 4: exact prefix match preserved across Turn 3 -> Turn 4!
    await ask('Anything else?');
    const turn4Req = requests[5]!;
    expect(turn4Req.messages.slice(0, turn3Req.messages.length)).toEqual(turn3Req.messages);
  });
});

describe('P1 review fixes regression coverage', () => {
  it('deduplicates kickoff text by exact normalized whole message only (never substring)', () => {
    const td = new TurnDelivery({} as any, 'main', false);
    td.recordInFlightKickoff('I am checking Paris now.');
    expect(td.alreadyDelivered('Paris')).toBe(false);
    expect(td.alreadyDelivered('I am checking Paris now.')).toBe(true);
    expect(td.alreadyDelivered('  i am checking   paris now.  ')).toBe(true);
  });

  it('does not suggest standalone SendToUser in level-1 escalating nudge', () => {
    const td = new TurnDelivery({} as any, 'main', false);
    const nudges: ChatMessage[] = [];
    const ts = new TurnStateHandle({ maxSteps: 20 });
    (td as any).turnStartMs = Date.now() - 5_000;
    ts.stepIndex = 0;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    ts.stepIndex = 1;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    ts.stepIndex = 2;
    td.remindProgress([makeToolCall('box_exec')], ts, undefined, () => false, (m) => nudges.push(m), '帮我排查');
    expect(nudges).toHaveLength(2);
    expect(String(nudges[1]!.content)).not.toContain('SendToUser');
  });

  it('disables automatic in-flight kickoffs in group chats', async () => {
    const { server, speaker, userId } = makeTestServer();
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-grp',
        isGroup: true,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查私有文件',
        blockingToolWaitMs: 10,
        turnSilenceThresholdMs: 10,
      },
    );
    guard.armForToolBatch([makeToolCall('box_read_file', 'tc-1', { path: '/secret/notes.md' })]);
    await new Promise((r) => setTimeout(r, 60));
    guard.dispose();
    expect(delivery.inFlightKickoffSent).toBe(false);
  });

  it('uses local fallback without calling provider when user concurrencyLimit <= 1', async () => {
    const fetchMock = vi.fn(async () => new Response('should not be called', { status: 500 }));
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.db.setUserQuota(userId, { concurrencyLimit: 1 });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push((payload as any).entry);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-conc1',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查一下',
        blockingToolWaitMs: 15,
        turnSilenceThresholdMs: 15,
      },
    );
    guard.armForToolBatch([makeToolCall('box_exec', 'tc-1', { command: 'ls' })]);
    await new Promise((r) => setTimeout(r, 100));
    guard.dispose();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(appended).toHaveLength(1);
    expect(appended[0].syntheticFallback).toBe(true);
  });

  it('clears retracted reasoning when sidecar emits discard-prefix-as-reasoning', async () => {
    const fetchMock = vi.fn(async () => {
      const chunks = [
        { choices: [{ delta: { content: 'internal thought</think>我先帮你看下日志。' }, finish_reason: 'stop' }] },
      ];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push((payload as any).entry);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-discard',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查一下',
        blockingToolWaitMs: 15,
        turnSilenceThresholdMs: 15,
      },
    );
    guard.armForToolBatch([makeToolCall('box_exec', 'tc-1', { command: 'ls' })]);
    await new Promise((r) => setTimeout(r, 120));
    guard.dispose();
    expect(appended).toHaveLength(1);
    expect(appended[0].message.content).toBe('我先帮你看下日志。');
    expect(appended[0].message.content).not.toContain('internal thought');
  });

  it('aborts in-flight sidecar kickoff immediately when streaming draft begins', async () => {
    let sawAbort = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          sawAbort = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
      throw new Error('unreachable');
    });
    const { server, speaker, userId } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'p', apiFormat: 'openai', baseUrl: 'https://provider.invalid/v1', apiKey: 'test-key' }],
      profiles: [{ id: 'fast', providerId: 'p', model: 'fast-model' }],
      defaultRoute: { profileId: 'fast' },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });
    const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
    const ac = new AbortController();
    const appended: any[] = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      if (ch === 'transcript' && (payload as any)?.entry?.id?.startsWith('kickoff-')) appended.push(payload);
      return origPublish(ch, payload, aud);
    });
    const guard = createInFlightKickoffGuard(
      { db: server.db, bus: server.bus, router: server.router, isDemoLlmMode: () => false, isAgentAlive: () => true },
      {
        conversation: speaker,
        speaker,
        userId,
        requestId: 'req-stream-race',
        isGroup: false,
        isHiddenTurn: false,
        turnSignal: ac.signal,
        delivery,
        getUserPrompt: () => '帮我查一下',
        blockingToolWaitMs: 15,
        turnSilenceThresholdMs: 15,
      },
    );
    guard.armForToolBatch([makeToolCall('box_exec', 'tc-1', { command: 'ls' })]);
    await new Promise((r) => setTimeout(r, 40));
    delivery.notifyStreamingVisible();
    await new Promise((r) => setTimeout(r, 80));
    guard.dispose();
    expect(sawAbort).toBe(true);
    expect(appended).toHaveLength(0);
    expect(delivery.inFlightKickoffSent).toBe(false);
  });
});
