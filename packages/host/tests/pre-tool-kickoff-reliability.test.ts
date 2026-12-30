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
import { createStepStream } from '../src/kernel/turn-stream.js';
import { TurnStateHandle } from '../src/kernel/engine/index.js';
import { isContextReminder } from '../src/kernel/context-planner.js';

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
});

describe('kickoff hardening (PR #685 P2 #1-#3, #5-#8)', () => {
  it('does not overwrite foreground route pin when a sidecar request fails over', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push(`${url}:${body.model}`);
      if (body.model === 'primary-model') {
        return new Response('overloaded', { status: 503 });
      }
      const frame = {
        choices: [{ delta: { content: 'fallback ok' }, finish_reason: 'stop' }],
      };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const { server } = makeTestServer(fetchMock as any);
    server.router.updateConfig({
      version: 1,
      providers: [
        { id: 'p1', apiFormat: 'openai', baseUrl: 'https://p1.invalid/v1', apiKey: 'k1' },
        { id: 'p2', apiFormat: 'openai', baseUrl: 'https://p2.invalid/v1', apiKey: 'k2' },
      ],
      profiles: [
        { id: 'prof1', providerId: 'p1', model: 'primary-model' },
        { id: 'prof2', providerId: 'p2', model: 'backup-model' },
      ],
      defaultRoute: { profileId: 'prof1', fallbacks: [{ profileId: 'prof2' }] },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    });

    const pinMap = (server.router as any).pinnedCandidate as Map<
      string,
      { profileId: string; primaryProfileId: string; expiresAtMs: number }
    >;
    pinMap.set('main:chat', {
      profileId: 'prof1',
      primaryProfileId: 'prof1',
      expiresAtMs: Date.now() + 60_000,
    });

    for await (const _ev of server.router.streamWithFallback('main', {
      messages: [{ role: 'user', content: 'ping' }],
      metadata: { agentId: 'main', sidecar: true, kickoff: true },
    })) {
      // drain
    }

    expect(calls.some((c) => c.endsWith(':backup-model'))).toBe(true);
    expect(pinMap.get('main:chat')?.profileId).toBe('prof1');
  });

  it('suppresses subsequent pre-tool flush after a completed SendToUser tool-call even without onToolCallStart', () => {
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
        requestId: 'req-send-suppress',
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

    stream.accept({ type: 'tool-call', call: makeToolCall('SendToUser', 'tc-send', { content: 'hi' }) }, cand);
    stream.accept({ type: 'text', delta: 'Subsequent prose should stay buffered.' }, cand);
    stream.accept({ type: 'tool-call', call: makeToolCall('box_read_file', 'tc-read', { path: 'a.txt' }) }, cand);
    const sent = published.filter((p) => p.channel === 'transcript' && p.payload.entry?.kind === 'send-message');
    expect(sent).toHaveLength(0);
    stream.dispose(false);
  });

  it('keeps prose buffered across reasoning deltas and never leaks prefilled thoughts split across </think>', () => {
    const { server, speaker, userId } = makeTestServer();
    const published: Array<{ channel: string; payload: any }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    vi.spyOn(server.bus, 'publish').mockImplementation((ch, payload, aud) => {
      published.push({ channel: ch, payload });
      return origPublish(ch, payload, aud);
    });
    const cand = {
      providerId: 'p',
      profileId: 'prof',
      model: 'm',
      effort: 'default',
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      provider: { apiFormat: 'openai', kind: 'openai' },
    } as any;

    const sentEntries = () =>
      published.filter((p) => p.channel === 'transcript' && p.payload.entry?.kind === 'send-message');

    // (a) "The answer is " -> reasoning -> "42." stays buffered and publishes once at settlement
    {
      const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
      const abort = new AbortController();
      const stream = createStepStream(
        { db: server.db, bus: server.bus, turnSteer: server.kernel.turnSteer, results: (server.kernel as any).results },
        {
          conversation: speaker,
          speaker,
          userId,
          requestId: 'req-buffered-reasoning',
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

      stream.accept({ type: 'text', delta: 'The answer is ' }, cand);
      stream.accept({ type: 'reasoning', delta: 'double checking math' }, cand);
      expect(sentEntries()).toHaveLength(0);

      stream.accept({ type: 'text', delta: '42.' }, cand);
      stream.accept({ type: 'done', stopReason: 'stop' }, cand);
      stream.finish();
      expect(sentEntries()).toHaveLength(0);

      stream.reply.finalize();
      expect(sentEntries()).toHaveLength(1);
      expect(sentEntries()[0]!.payload.entry.message.content).toBe('The answer is 42.');
      stream.dispose(false);
    }

    published.length = 0;

    // (b) "prefilled thought" -> reasoning -> "</thi" -> "nk>final answer" never publishes private thought
    {
      const delivery = new TurnDelivery(server.kernel.turns, speaker.id, false);
      const abort = new AbortController();
      const stream = createStepStream(
        { db: server.db, bus: server.bus, turnSteer: server.kernel.turnSteer, results: (server.kernel as any).results },
        {
          conversation: speaker,
          speaker,
          userId,
          requestId: 'req-split-think',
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

      stream.accept({ type: 'text', delta: 'prefilled thought' }, cand);
      stream.accept({ type: 'reasoning', delta: 'internal reasoning' }, cand);
      expect(sentEntries()).toHaveLength(0);

      stream.accept({ type: 'text', delta: '</thi' }, cand);
      expect(sentEntries()).toHaveLength(0);

      stream.accept({ type: 'text', delta: 'nk>final answer' }, cand);
      stream.accept({ type: 'done', stopReason: 'stop' }, cand);
      stream.finish();
      expect(sentEntries()).toHaveLength(0);

      stream.reply.finalize();
      expect(sentEntries()).toHaveLength(1);
      expect(sentEntries()[0]!.payload.entry.message.content).toBe('final answer');
      expect(sentEntries()[0]!.payload.entry.message.content).not.toContain('prefilled thought');
      stream.dispose(false);
    }
  });

  it('checks reusablePrefixMessages tail in detectRecentSilentToolContagion', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'check 1' },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_exec', 't1')] },
      { role: 'tool', toolCallId: 't1', name: 'box_exec', content: '{}' },
      { role: 'assistant', content: 'Done 1.' },
      { role: 'user', content: 'check 2' },
      { role: 'assistant', content: '', toolCalls: [makeToolCall('box_exec', 't2')] },
      { role: 'tool', toolCallId: 't2', name: 'box_exec', content: '{}' },
      { role: 'assistant', content: 'Done 2.' },
      { role: 'user', content: 'check 3' },
    ];
    expect(detectRecentSilentToolContagion(msgs).shouldReinforce).toBe(true);
    const reusablePrefixMessages: ChatMessage[] = [
      buildStepZeroKickoffReinforcement('check 3'),
    ];
    expect(detectRecentSilentToolContagion(msgs, { reusablePrefixMessages }).shouldReinforce).toBe(false);
  });

  it('includes fast-main-thread branch offloading in bundled EN/ZH prompts and omits it when delegation is unavailable', () => {
    const { server, speaker, userId } = makeTestServer();
    for (const locale of ['en', 'zh'] as const) {
      const withDelegation = server.kernel.prompts.assemble({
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
      expect(withDelegation.prompt).toContain('DispatchWorkerTask');
      if (locale === 'zh') {
        expect(withDelegation.prompt).toContain('主线程快问快答，重活下沉分支');
        expect(withDelegation.prompt).toContain('轻量局部改查直接在主线程完成');
      } else {
        expect(withDelegation.prompt).toContain('Keep the main thread fast');
        expect(withDelegation.prompt).toContain('focused edits/searches');
      }

      const withoutDelegation = server.kernel.prompts.assemble({
        role: 'parent',
        locale,
        speaker,
        conversation: speaker,
        userId,
        boxMode: 'host',
        boxWorkspaceRoot: '/projects/demo',
        boxGuiAvailable: false,
        cuaAvailable: false,
        permittedTools: [{ name: 'box_read_file' }, { name: 'box_edit_file' }],
      });
      expect(withoutDelegation.prompt).not.toContain('DispatchWorkerTask');
      expect(withoutDelegation.prompt).not.toContain('spawn_subagent');
      expect(withoutDelegation.prompt).not.toContain('## 16. Delegation');
      expect(withoutDelegation.prompt).not.toContain('主线程快问快答，重活下沉分支');
    }
  });
});
