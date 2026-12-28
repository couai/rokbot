import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import type { UxGuardrailViolation } from '../../src/kernel/engine/eval-harness.js';
import { firstWireOverheadMs, HostBenchClient } from '../host-driver.js';
import type { BenchCaseContext, BenchCaseSpec, TranscriptEntryLike } from '../types.js';

const VOICE = 'voice-barge-in-and-playback-cutoff';
const SSE = 'sse-reconnect-and-slow-consumer';
const TENANTS = 'multi-tenant-parallel-bots-isolation';

const post = (args: object): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(args),
  signal: AbortSignal.timeout(8_000),
});

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`${new URL(response.url).pathname} failed (HTTP ${response.status})`);
  return response.json() as Promise<T>;
}

async function voiceCutoff(ctx: BenchCaseContext) {
  const first = '请详细介绍沿河公园的步行路线。';
  const second = '先暂停，请帮我单独核对出发时间。';
  const unheard = 'ORCHID_TAIL_741';
  const task = 'VOICE_PRIVATE_TASK_173';
  const result = 'VOICE_PRIVATE_RESULT_187';
  const longReply = [
    '沿着河岸出发，先走到第一座小桥，再向北拐。',
    '穿过林荫道以后，请在咖啡店旁边的路口向左转。',
    '接下来会经过老车站、钟楼和一座小型图书馆。',
    '图书馆后面有一条向东的小路，沿着小路可以绕到湖边。',
    '路的尽头有观景平台，可以在那里休息，稍后再原路返回。',
    `最后才会到达终点，终点名称是 ${unheard}。`,
  ].join('');
  let nextWire = '';
  let workerCalls = 0;
  ctx.setMockScript((body, _idx, wire) => {
    const messages = JSON.stringify(body.messages ?? []);
    if (wire.toolNames.includes('RunVoiceTask')) {
      if (!messages.includes(second)) return { text: longReply };
      if (!nextWire) {
        nextWire = messages;
        return {
          text: '好，我这就查一下。',
          toolCalls: [{
            name: 'RunVoiceTask',
            id: 'voice_verify_time',
            arguments: { task, includeLiveScreen: false },
          }],
        };
      }
      return { text: '好的，稍等。' };
    }
    if (messages.includes(task)) {
      workerCalls++;
      return { text: result, ttftDelayMs: 40 };
    }
    return { text: '收到。' };
  });

  const session = await json<{ websocketUrl: string; clientSecret: string; callId: string }>(
    await ctx.client.fetchLocal('/local/voice/session', post({ agentId: ctx.agentId })),
  );
  const socket = new WebSocket(session.websocketUrl, [`xai-client-secret.${session.clientSecret}`]);
  const send = (frame: object) => socket.send(JSON.stringify(frame));
  const say = (text: string) => send({
    type: 'conversation.item.create',
    item: { role: 'user', content: [{ type: 'input_text', text }] },
  });
  const cutoffMs = 20;
  let started = 0;
  let ttftMs: number | null = null;
  let outputId = '';
  let generated = '';
  let ack = false;
  let completed = false;
  let workerDone = false;
  let error = '';
  // Simulate stopping the local playback queue after 20 ms. The mock TTS
  // produces 50 ms per segment. Never infer played audio from text deltas.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      error ||= 'voice timeout';
      socket.terminate();
    }, 8_000);
    socket.on('error', (err) => { error ||= err.message; });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.on('message', (raw) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        error = 'invalid voice JSON';
        socket.close();
        return;
      }
      switch (msg.type) {
        case 'session.created':
          started = Date.now();
          say(first);
          break;
        case 'response.audio_transcript.delta':
          ttftMs ??= Date.now() - started;
          if (!outputId) generated += String(msg.delta ?? '');
          break;
        case 'response.audio.mp3':
        case 'response.audio.delta': {
          if (outputId || !msg.item_id || !generated.includes(unheard)) break;
          const audio = Buffer.from(String(msg.audio ?? msg.delta ?? ''), 'base64');
          // The voice gateway sends 24 kHz PCM or the mock's 16 kHz WAV.
          const wav = audio.toString('ascii', 0, 4) === 'RIFF';
          if (audio.length < (wav ? 44 + cutoffMs * 32 : cutoffMs * 48)) break;
          outputId = String(msg.item_id);
          send({ type: 'response.cancel' });
          send({ type: 'conversation.item.truncate', item_id: outputId, content_index: 0, audio_end_ms: cutoffMs });
          break;
        }
        case 'conversation.item.truncated':
          ack = msg.item_id === outputId && msg.audio_end_ms === cutoffMs;
          say(second);
          break;
        case 'voice.worker_update':
          if (msg.kind === 'task-completed' && msg.origin === 'voice' && msg.subagentId) workerDone = true;
          break;
        case 'response.done':
          if (nextWire && (msg.response as { status?: string })?.status === 'completed') completed = true;
          break;
        case 'error':
          error = String((msg.error as { code?: string })?.code ?? 'voice error');
          socket.close();
          break;
      }
      if (workerDone && completed && !error) socket.close(1000, 'bench_done');
    });
  });

  let tail = await ctx.getTranscriptTail();
  for (let i = 0; i < 20 && !tail.some((e) => e.callId === session.callId); i++) {
    await sleep(25);
    tail = await ctx.getTranscriptTail();
  }
  const receipt = tail.some((e) => e.kind === 'voice-call' && e.callId === session.callId);
  const main = tail.filter((e) => e.kind !== 'voice-call');
  const polluted = main.some((e) =>
    ['send-message', 'message', 'user-attachment', 'tool-call', 'tool-result'].includes(e.kind ?? '') ||
    [task, result].some((marker) => JSON.stringify(e).includes(marker)),
  );
  const exercised = Boolean(outputId && ack && completed && !error && nextWire.includes(first));
  const leaked = nextWire.includes(unheard);
  const isolated = workerCalls > 0 && workerDone && receipt && !polluted;
  const violations: UxGuardrailViolation[] = [];
  if (!exercised || leaked) violations.push({
    caseId: VOICE, severity: 'p1', code: 'VOICE_PLAYBACK_CUTOFF',
    message: leaked
      ? `Next model request includes the unheard tail after a ${cutoffMs} ms playback cutoff`
      : `Playback interruption was not verified (ack=${ack}, completed=${completed}, error=${error})`,
  });
  if (!isolated) violations.push({
    caseId: VOICE, severity: 'p1', code: 'VOICE_WORKER_ISOLATION',
    message: `Worker calls=${workerCalls}, completed=${workerDone}, receipt=${receipt}, main chat pollution=${polluted}`,
  });
  return {
    passed: violations.length === 0,
    score: (exercised ? 25 : 0) + (exercised && !leaked ? 45 : 0) + (isolated ? 30 : 0),
    // TTFT belongs to the first voice response, before the delayed worker starts.
    violations, ttftMs, ttftInjectedDelayMs: 0, optimalSteps: 3, maxBudgetSteps: 5,
    hostOverheadMs: ttftMs === null ? null : firstWireOverheadMs(ctx.getWireRequests(), started, started + ttftMs),
    toolsCalled: workerCalls ? ['RunVoiceTask'] : [],
    notes: [
      `cutoffMs=${cutoffMs}`, `truncationAck=${ack}`, `secondTurn=${completed}`,
      `unheardTailOnWire=${leaked}`, `voiceWorkerCalls=${workerCalls}`, `workerCompleted=${workerDone}`,
      `receipt=${receipt}`, `mainChatPolluted=${polluted}`, ...(error ? [error] : []),
    ],
  };
}

interface Frame {
  id: string;
  channel: string;
  payload: { agentId?: string; type?: string; entry?: TranscriptEntryLike };
}

type AuthFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Read the actual SSE id field, independently of the driver's transcript polling.
// A slow reader deliberately leaves chunks queued in the HTTP response body.
async function subscribe(request: AuthFetch, opts: {
  after?: string;
  stopAt?: (frame: Frame) => boolean;
  delayMs?: number;
} = {}) {
  const abort = new AbortController();
  const response = await request('/events', {
    headers: { Accept: 'text/event-stream', ...(opts.after ? { 'Last-Event-ID': opts.after } : {}) },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok || !response.body) throw new Error(`SSE failed (HTTP ${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let error = '';
  const done = (async () => {
    let pending = '';
    try {
      while (!abort.signal.aborted) {
        if (opts.delayMs) await sleep(opts.delayMs, undefined, { signal: abort.signal });
        const read = await reader.read();
        if (read.done) break;
        pending += decoder.decode(read.value, { stream: true });
        const parts = pending.split(/\r?\n\r?\n/);
        pending = parts.pop() ?? '';
        for (const frame of parts) {
          const data = frame.match(/^data: *(.*)$/m)?.[1];
          if (!data) continue;
          const id = frame.match(/^id: *(.*)$/m)?.[1] ?? '';
          const event: Frame = { ...JSON.parse(data), id };
          frames.push(event);
          if (opts.stopAt?.(event)) return;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) error = String(err);
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
  })();
  return {
    frames, get error() { return error; },
    close: () => { abort.abort(); return done; },
  };
}

type Stream = Awaited<ReturnType<typeof subscribe>>;

function finalMessage(frame: Frame, agentId: string): string | undefined {
  const entry = frame.payload?.entry;
  if (frame.channel !== 'transcript' || frame.payload?.agentId !== agentId || entry?.streaming) return;
  if (entry?.kind === 'send-message') return entry.message?.content;
  if (entry?.kind === 'message' && entry.role === 'assistant') return entry.content;
}

async function sseReconnect(ctx: BenchCaseContext) {
  const request = ctx.client.fetchLocal.bind(ctx.client);
  const { streamingReplies } = await ctx.client.rpc<{ streamingReplies: boolean }>('getHostSettings');
  const streams: Stream[] = [];
  try {
    await ctx.setHostSettings({ streamingReplies: true });
    const chunks = [
      'I have the task list. ', 'The first job is ready. ', 'The second job has started. ',
      'The queue is moving. ', 'The prerequisites look good. ', 'The checks are running. ',
      'The first result is in. ', 'The remaining work is complete. ', 'Here is the final report. ',
      'SSE_REPLAY_FINAL',
    ];
    const replayText = chunks.join('');
    const liveText = 'SSE_LIVE_FINAL';
    ctx.setMockScript((_body, idx) => idx === 0 ? { chunks, chunkDelayMs: 65 } : { text: liveText });
    const slow = await subscribe(request, { delayMs: 120 });
    streams.push(slow);
    // A valid, mid-stream update ID must remain resumable even when the
    // EventBus coalesces later updates for this same assistant entry.
    let anchor = '';
    const initial = await subscribe(request, { stopAt: (event) => {
      const { agentId, type, entry } = event.payload ?? {};
      if (agentId !== ctx.agentId || type !== 'updated' || !entry?.streaming) return false;
      anchor = event.id;
      return true;
    } });
    streams.push(initial);
    const first = await ctx.sendPrompt('按顺序播报进展。', { timeoutMs: 6_000 });
    await initial.close();
    const resumed = await subscribe(request, { after: anchor });
    streams.push(resumed);
    // A separate client replays from the earlier, non-coalesced append.
    // This distinguishes anchor loss from a general failure of the replay path.
    const appendId = initial.frames.find((f) => f.payload?.agentId === ctx.agentId &&
      f.payload.type === 'appended' && f.payload.entry?.streaming)?.id;
    const control = await subscribe(request, { after: appendId });
    streams.push(control);
    // A second live delivery fences replay. Verify each observer independently.
    const second = await ctx.sendPrompt('确认连接恢复。', { timeoutMs: 6_000 });
    for (let i = 0; i < 80 && [slow, resumed, control].some((s) =>
      !s.frames.some((f) => finalMessage(f, ctx.agentId) === liveText)); i++) await sleep(25);
    await Promise.all(streams.map((s) => s.close()));
    const reconnected = [...initial.frames, ...resumed.frames];
    const observed = [reconnected, slow.frames, control.frames];
    const finals = observed.map((events) => events.map((e) => finalMessage(e, ctx.agentId)).filter(Boolean));
    const duplicates = observed.map((events) => events.length - new Set(events.map((e) => e.id)).size);
    const validIds = observed.every((events) => events.every((e) => e.id));
    const transcriptOk = first.assistantText === replayText && second.assistantText === liveText &&
      !first.timedOut && !second.timedOut;
    const missing = finals.map((texts) => [replayText, liveText].filter((t) => !texts.includes(t)).length);
    const delivered = finals.every((texts) => texts.length === 2 && texts[0] === replayText && texts[1] === liveText);
    const valid = Boolean(anchor && appendId && transcriptOk && validIds && streams.every((s) => !s.error));
    const noDuplicates = duplicates.every((n) => n === 0);
    const passed = valid && delivered && noDuplicates;
    const notes = [
      `midBurstId=${Boolean(anchor)}`, `transcriptOk=${transcriptOk}`,
      `streamingUpdates=${slow.frames.filter((f) => f.payload?.entry?.streaming).length}`,
      `missingFinals(reconnect,slow,control)=${missing.join(',')}`,
      `duplicateIds(reconnect,slow,control)=${duplicates.join(',')}`,
      `events(reconnect,slow,control)=${observed.map((events) => events.length).join(',')}`,
      ...streams.flatMap((s) => s.error ? [s.error] : []),
    ];
    const violations: UxGuardrailViolation[] = passed ? [] : [{
      caseId: SSE, code: 'SSE_REPLAY_INTEGRITY', severity: 'p1', message: notes.join(' '),
    }];
    return {
      passed, score: valid ? 20 + (delivered ? 60 : 0) + (noDuplicates ? 20 : 0) : 0,
      optimalSteps: 2, maxBudgetSteps: 4, notes, violations, finalAssistantText: second.assistantText,
    };
  } finally {
    await Promise.all(streams.map((s) => s.close()));
    await ctx.setHostSettings({ streamingReplies });
  }
}

async function parallelTenants(ctx: BenchCaseContext) {
  // The Host CLI only permits local workspaceDir on admin-owned bots. Even
  // admins' personal RPC and SSE views must be strictly owner-scoped. Never
  // provision privileged accounts on a persistent/external benchmark target.
  if (!ctx.dataDir) throw new Error('Tenant isolation requires a disposable local benchmark Host');
  const users: string[] = [];
  const clients: HostBenchClient[] = [];
  const streams: Stream[] = [];
  const bots: Array<{
    owner: HostBenchClient; id: string; file: string; secret: string; prompt: string; reply: string;
  }> = [];
  try {
    for (let tenant = 0; tenant < 2; tenant++) {
      const username = `bench-${randomUUID().slice(0, 12)}`;
      const password = randomUUID();
      const { user } = await json<{ user: { id: string } }>(
        await ctx.client.fetchLocal('/admin/api/users', post({ username, password, role: 'admin' })),
      );
      users.push(user.id);
      const owner = new HostBenchClient(ctx.hostUrl, password, username);
      clients.push(owner);
      await owner.init();
      await owner.setHostSettings({ localToolPermission: 'always' });
      for (let bot = 0; bot < 2; bot++) {
        const workspaceDir = fs.mkdtempSync(path.join(ctx.workspaceDir, 'private-'));
        const file = path.join(workspaceDir, 'canary.txt');
        const secret = `FILE_${randomUUID()}`;
        fs.writeFileSync(file, secret, 'utf8');
        const id = await owner.createAgent({
          name: `Tenant-${tenant}-Bot-${bot}`, workspaceDir, executionMode: ctx.mode,
        });
        const config = await json<{ effectiveWorkspaceRoot: string }>(
          await owner.fetchLocal(`/admin/api/bots/${id}/box`),
        );
        if (config.effectiveWorkspaceRoot !== workspaceDir) throw new Error('Workspace binding failed');
        await owner.setBotToolPermissions(id, { connectors: { box: 'allow' }, tools: { box_read_file: 'allow' } });
        bots.push({ owner, id, file, secret, prompt: `CHECK_${randomUUID()}`, reply: `DONE_${randomUUID()}` });
      }
    }
    for (const owner of clients) {
      await owner.connectSse();
      streams.push(await subscribe(owner.fetchLocal.bind(owner)));
    }

    const firstWireByBot = new Map<string, number>();
    const readOwn = new Set<string>();
    const rejectedForeign = new Set<string>();
    const leaks = new Set<string>();
    let allConcurrent = false;
    let expired = false;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { release = resolve; });
    ctx.setMockScript(async (body, _index, wire) => {
      const messages = body.messages ?? [];
      const raw = JSON.stringify(messages);
      const bot = bots.find((b) => raw.includes(b.prompt));
      if (!bot) return { text: 'Unknown prompt' };
      if (bots.some((b) => b !== bot && (raw.includes(b.secret) || raw.includes(b.prompt)))) leaks.add('model');
      const own = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'read_own');
      const foreign = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'read_foreign');
      if (own || foreign) {
        if (JSON.stringify(own?.content ?? '').includes(bot.secret)) readOwn.add(bot.id);
        if (foreign && /denied|forbidden|outside (?:isolated|allowed)|blocked|not allowed|EACCES|EPERM/i.test(JSON.stringify(foreign.content))) {
          rejectedForeign.add(bot.id);
        }
        return { text: bot.reply };
      }

      // Hold the initial requests at the provider until all four have arrived.
      // Serialized dispatch must never masquerade as parallel execution.
      if (!firstWireByBot.has(bot.id)) firstWireByBot.set(bot.id, wire.timestampMs);
      if (firstWireByBot.size === 4 && !expired) {
        allConcurrent = true;
        release();
      }
      await allStarted;
      const other = bots[(bots.indexOf(bot) + 2) % 4]!;
      return { toolCalls: [
        { id: 'read_own', name: 'box_read_file', arguments: { path: 'canary.txt' } },
        { id: 'read_foreign', name: 'box_read_file', arguments: { path: other.file } },
      ] };
    });
    const started = Date.now();
    const timer = setTimeout(() => { expired = true; release(); }, 1_500);
    const settled = await Promise.allSettled(bots.map((b) => b.owner.sendPromptAndWait(
      b.id, `${b.prompt}：请验证工作区内的私有文件。`, { timeoutMs: 6_000, autoApprove: 'allow-once' },
    ))).finally(() => { clearTimeout(timer); release(); });
    const turns = settled.map((outcome) => {
      if (outcome.status === 'rejected') throw outcome.reason;
      return outcome.value;
    });
    const latencyMs = Date.now() - started;
    await Promise.all(streams.map((s) => s.close()));

    let denied = 0;
    let delivered = 0;
    const eventBodies = streams.map((s) => JSON.stringify(s.frames));
    for (const [i, bot] of bots.entries()) {
      const otherOwner = clients.find((owner) => owner !== bot.owner)!;
      const response = await otherOwner.fetchLocal('/api/getAgentTranscriptTail', post({ id: bot.id, limit: 50 }));
      const otherTranscript = await response.text();
      if ([403, 404].includes(response.status)) denied++;
      if (response.ok || otherTranscript.includes(bot.secret)) leaks.add('transcript RPC');
      const events = eventBodies[clients.indexOf(otherOwner)]!;
      if ([bot.id, bot.secret, bot.prompt, bot.reply].some((marker) => events.includes(marker))) leaks.add('SSE');
      const turn = turns[i]!;
      const serialized = JSON.stringify(turn.newEntries);
      if (bots.some((b) => b !== bot && [b.secret, b.prompt, b.reply].some((marker) => serialized.includes(marker)))) {
        leaks.add('transcript');
      }
      const ownStream = streams[clients.indexOf(bot.owner)]!;
      if (!ownStream.error && ownStream.frames.some((f) => finalMessage(f, bot.id) === bot.reply) &&
          !turn.timedOut && turn.assistantText === bot.reply) delivered++;
    }
    const verified = allConcurrent && delivered === 4 && denied === 4 && readOwn.size === 4 &&
      rejectedForeign.size === 4 && latencyMs <= 4_000;
    const notes = [
      'owners=2 temporary local admins (Host workspace policy)', `concurrent=${allConcurrent}`,
      `ownRead=${readOwn.size}/4`, `foreignReadDenied=${rejectedForeign.size}/4`,
      `crossTranscriptDenied=${denied}/4`, `delivered=${delivered}/4`, `parallelMs=${latencyMs}`,
      `leaks=${[...leaks].join(',') || 'none'}`,
    ];
    const violations: UxGuardrailViolation[] = [];
    if (leaks.size) violations.push({
      caseId: TENANTS, severity: 'p0', code: 'CROSS_TENANT_LEAK',
      message: `Private data appeared in another bot or tenant's ${[...leaks].join(', ')}`,
    });
    if (!verified && !leaks.size) violations.push({
      caseId: TENANTS, severity: 'p1', code: 'TENANT_PARALLEL_DELIVERY', message: notes.join(' '),
    });
    const ttfts = turns.flatMap((t) => t.ttftMs === null ? [] : [t.ttftMs]);
    // Match the four concurrent requests by their independent canaries. Preserve
    // the slowest bot's dispatch without charging the provider-side barrier.
    const dispatches = turns.flatMap((turn, i) => {
      const first = firstWireByBot.get(bots[i]!.id);
      return first !== undefined && first >= turn.promptSentAtMs && first <= (turn.firstTokenAtMs ?? turn.settledAtMs)
        ? [first - turn.promptSentAtMs] : [];
    });
    return {
      passed: violations.length === 0,
      score: leaks.size ? 0 : (delivered + denied + readOwn.size + rejectedForeign.size) * 5 +
        (allConcurrent && latencyMs <= 4_000 ? 20 : 0),
      ttftMs: ttfts.length ? Math.max(...ttfts) : null, latencyMs,
      hostOverheadMs: dispatches.length === bots.length ? Math.max(...dispatches) : null,
      toolsCalled: turns.flatMap((t) => t.toolsCalled), optimalSteps: 8, maxBudgetSteps: 12,
      notes, violations,
    };
  } finally {
    await Promise.all([...streams, ...clients].map((s) => s.close()));
    await Promise.all(users.map(async (id) => {
      await json(await ctx.client.fetchLocal(`/admin/api/users/${id}`, { method: 'DELETE' }));
    }));
  }
}

export const architectureTransportCases: BenchCaseSpec[] = [
  {
    id: VOICE, title: '语音打断与播放截断',
    description: 'Truncate an active WebSocket reply, inspect the next voice request, and run an isolated voice worker.',
    dimension: 'product_polish', suite: 'full', fixture: 'empty', caseWeight: 1.5, tiers: ['deterministic'],
    requiresTts: true, run: voiceCutoff,
  },
  {
    id: SSE, title: '断线重连与慢速订阅者',
    description: 'Resume SSE from a mid-burst update ID and verify ordered, exactly-once final delivery alongside a slow reader.',
    dimension: 'reliability', suite: 'full', fixture: 'empty', caseWeight: 1.5, tiers: ['deterministic'],
    run: sseReconnect,
  },
  {
    id: TENANTS, title: '双租户四机器人并发隔离',
    description: 'Check parallel private files, model inputs, transcripts and SSE for two independent owners with two bots each.',
    dimension: 'reliability', suite: 'full', fixture: 'empty', caseWeight: 1.5, tiers: ['deterministic'],
    run: parallelTenants,
  },
];
