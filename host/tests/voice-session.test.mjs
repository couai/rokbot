import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { VoiceSession } from '../server/voice-session.mjs';

class FakeWebSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.sent = [];
  }
  send(payload) { this.sent.push(JSON.parse(payload)); }
  ping() {}
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
}

const PCM_SAMPLE = Buffer.alloc(480);

test('empty ambient noise after speech does not cancel an in-flight voice turn before playback starts', async t => {
  const ws = new FakeWebSocket();
  const transcripts = ['Hello, can you hear me?', '   '];
  let releaseHost;
  const hostCalls = [];
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    speech: {
      async transcribe() { return { text: transcripts.shift() ?? '' }; },
    },
    synthesis: {
      async *stream() { yield Buffer.from([1, 2, 3, 4]); },
    },
    hostCall: async (method) => {
      hostCalls.push(method);
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') {
        await new Promise((resolve) => { releaseHost = resolve; });
        return { answer: 'Yes, I hear you.', refusal: null, isStillWorking: false };
      }
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 400 });
  while (!releaseHost) await new Promise((resolve) => setImmediate(resolve));

  // Ambient noise arrives while Bot is still thinking and ASR transcribes it to empty text.
  session.speechStarted({ audioStartMs: 1200 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 1500 });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(ws.sent.some((e) => e.type === 'response.cancelled'), false);
  releaseHost();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(hostCalls.includes('nudgeVoiceCall'), true);
  assert.equal(ws.sent.some((e) => e.type === 'response.audio.delta'), true);
  assert.equal(ws.sent.some((e) => e.type === 'response.done'), true);
});

test('non-empty follow-up speech cancels an in-flight voice turn once ASR confirms real speech', async t => {
  const ws = new FakeWebSocket();
  const transcripts = ['First question', 'Actually stop and answer this'];
  let releaseFirst;
  const nudges = [];
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    speech: {
      async transcribe() { return { text: transcripts.shift() ?? '' }; },
    },
    synthesis: {
      async *stream() { yield Buffer.from([1, 2, 3, 4]); },
    },
    hostCall: async (method, args) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') {
        nudges.push(args.request);
        if (args.request === 'First question') {
          await new Promise((resolve) => { releaseFirst = resolve; });
          return { answer: 'Old answer', refusal: null, isStillWorking: false };
        }
        return { answer: 'New answer', refusal: null, isStillWorking: false };
      }
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!releaseFirst) await new Promise((resolve) => setImmediate(resolve));

  session.speechStarted({ audioStartMs: 500 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 900 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ws.sent.some((e) => e.type === 'response.cancelled'), true);

  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(nudges, ['First question', 'Actually stop and answer this']);
  const transcriptsSent = ws.sent.filter((e) => e.type === 'response.audio_transcript.done').map((e) => e.transcript);
  assert.deepEqual(transcriptsSent, ['New answer']);
});

test('speechStarted immediately barges in when the Bot is actively playing audio', async t => {
  const ws = new FakeWebSocket();
  let releaseStream;
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    speech: { async transcribe() { return { text: 'Hello' }; } },
    synthesis: {
      async *stream() {
        yield Buffer.from([1, 2, 3, 4]);
        await new Promise((resolve) => { releaseStream = resolve; });
        yield Buffer.from([5, 6, 7, 8]);
      },
    },
    hostCall: async (method) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') return { answer: 'Speaking now', refusal: null, isStillWorking: false };
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!releaseStream) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.speaker.isPlaying(), true);

  session.speechStarted({ audioStartMs: 600 });
  assert.equal(ws.sent.some((e) => e.type === 'response.cancelled'), true);
  assert.equal(session.speaker.active.size, 0);
  releaseStream();
});

test('VoiceSession starts emitting TTS audio before nudgeVoiceCall finishes when deltas stream in', async t => {
  const ws = new FakeWebSocket();
  let emitEvent;
  let finishNudge;
  const synthesized = [];
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    callId: 'call-live',
    speech: { async transcribe() { return { text: 'Speak early' }; } },
    synthesis: {
      async *stream(sentence) {
        synthesized.push(sentence);
        yield Buffer.from(`pcm:${sentence}`);
      },
    },
    hostEvents: async ({ signal, onEvent }) => {
      emitEvent = onEvent;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
    hostCall: async (method) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') return await new Promise((resolve) => { finishNudge = resolve; });
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!finishNudge || !emitEvent) await new Promise((resolve) => setImmediate(resolve));

  const firstSentence = `${'没问题，我现在开始帮你一步一步说明当前的处理进度和接下来的优化计划，保证声音音色前后连贯一致。'.repeat(4)}`;
  emitEvent({
    channel: 'voice-call-stream',
    payload: { agentId: 'bot-1', callId: 'call-live', turnSeq: 1, type: 'text-delta', delta: firstSentence },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Audio already streamed out while nudgeVoiceCall is still waiting for the rest of the reply!
  assert.deepEqual(synthesized, [firstSentence]);
  assert.equal(ws.sent.some((e) => e.type === 'response.audio.delta'), true);
  assert.equal(ws.sent.some((e) => e.type === 'response.done'), false);

  emitEvent({
    channel: 'voice-call-stream',
    payload: { agentId: 'bot-1', callId: 'call-live', turnSeq: 1, type: 'text-delta', delta: '这是第二句收尾。' },
  });
  finishNudge({ answer: `${firstSentence}这是第二句收尾。`, refusal: null, isStillWorking: false });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(synthesized, [firstSentence, '这是第二句收尾。']);
  assert.equal(ws.sent.some((e) => e.type === 'response.done'), true);
  const doneTranscript = ws.sent.find((e) => e.type === 'response.audio_transcript.done')?.transcript;
  assert.equal(doneTranscript, `${firstSentence}这是第二句收尾。`);
});

test('VoiceSession clears stale speech_started before sending audio deltas and saves turn audio into audioCache', async t => {
  const ws = new FakeWebSocket();
  const saved = [];
  let releaseNudge;
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    callId: 'call-cache',
    audioCache: {
      async put(meta, wav) { saved.push({ meta, bytes: wav.length }); },
    },
    speech: { async transcribe() { return { text: '测试保存录音' }; } },
    synthesis: {
      async *stream() { yield Buffer.from([1, 2, 3, 4, 5, 6]); },
    },
    hostCall: async (method) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') {
        await new Promise((resolve) => { releaseNudge = resolve; });
        return { answer: '收到，已经保存。', refusal: null, isStillWorking: false };
      }
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!releaseNudge) await new Promise((resolve) => setImmediate(resolve));

  // Ambient noise triggers a second speechStarted while Bot is still thinking;
  // it must emit speech_stopped before response.audio.delta so client isCallerSpeaking unlocks.
  session.speechStarted({ audioStartMs: 500 });
  releaseNudge();
  await new Promise((resolve) => setTimeout(resolve, 30));

  const stoppedIdx = ws.sent.findLastIndex((e) => e.type === 'input_audio_buffer.speech_stopped');
  const firstDeltaIdx = ws.sent.findIndex((e) => e.type === 'response.audio.delta');
  assert.ok(stoppedIdx !== -1 && firstDeltaIdx !== -1 && stoppedIdx < firstDeltaIdx);
  assert.deepEqual(saved.map(s => [s.meta.speaker, s.meta.text]), [
    ['user', '测试保存录音'],
    ['assistant', '收到，已经保存。'],
  ]);
});

test('VoiceSession paces audio.delta emissions beyond audioPaceLeadMs while keeping initial chunks immediate', async t => {
  const ws = new FakeWebSocket();
  const deltaTimes = [];
  const baseSend = ws.send.bind(ws);
  ws.send = (payload) => {
    const parsed = JSON.parse(payload);
    if (parsed.type === 'response.audio.delta') deltaTimes.push(Date.now());
    baseSend(payload);
  };
  const chunks = Array.from({ length: 6 }, (_, i) => Buffer.alloc(4800, i + 1));
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    callId: 'call-pace',
    audioPaceLeadMs: 120,
    speech: { async transcribe() { return { text: '请讲长一点' }; } },
    synthesis: {
      async *stream() {
        for (const chunk of chunks) yield chunk;
      },
    },
    hostCall: async (method) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') return { answer: '第一句。第二句。第三句。', refusal: null, isStillWorking: false };
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!ws.sent.some((e) => e.type === 'response.done')) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const emitted = ws.sent.filter((e) => e.type === 'response.audio.delta').map((e) => Buffer.from(e.delta, 'base64'));
  assert.equal(emitted.length, 6);
  emitted.forEach((buf, idx) => assert.equal(buf[0], idx + 1));
  assert.ok(deltaTimes[1] - deltaTimes[0] <= 80, `expected initial lead chunks immediate, got ${deltaTimes[1] - deltaTimes[0]} ms`);
  assert.ok(deltaTimes[5] - deltaTimes[0] >= 320, `expected total paced span >= 320 ms, got ${deltaTimes[5] - deltaTimes[0]} ms`);
});

test('VoiceSession aborts paced audio.delta emission immediately on response.cancel', async t => {
  const ws = new FakeWebSocket();
  const chunks = Array.from({ length: 10 }, (_, i) => Buffer.alloc(4800, i + 1));
  let session;
  let cancelAt;
  const baseSend = ws.send.bind(ws);
  ws.send = (payload) => {
    baseSend(payload);
    const parsed = JSON.parse(payload);
    if (parsed.type === 'response.audio.delta' && !cancelAt) {
      const deltaCount = ws.sent.filter((e) => e.type === 'response.audio.delta').length;
      if (deltaCount === 2) {
        cancelAt = Date.now();
        session.message({ type: 'response.cancel' });
      }
    }
  };
  session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    callId: 'call-pace-cancel',
    audioPaceLeadMs: 100,
    speech: { async transcribe() { return { text: '打断测试' }; } },
    synthesis: {
      async *stream() {
        for (const chunk of chunks) yield chunk;
      },
    },
    hostCall: async (method) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') return { answer: '这是一段足够长的回复用来验证中断停止。', refusal: null, isStillWorking: false };
      return {};
    },
  });
  t.after(async () => { await session.close(); });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!ws.sent.some((e) => e.type === 'response.cancelled')) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const cancelledAt = Date.now();
  const countAtCancel = ws.sent.filter((e) => e.type === 'response.audio.delta').length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const countAfterWait = ws.sent.filter((e) => e.type === 'response.audio.delta').length;

  assert.ok(cancelledAt - cancelAt < 200, `expected prompt cancel, took ${cancelledAt - cancelAt} ms`);
  assert.ok(countAtCancel >= 2 && countAtCancel < 10, `expected < 10 deltas before cancel, got ${countAtCancel}`);
  assert.equal(countAfterWait, countAtCancel);
});

test('VoiceSession persists assistant turn on close without response.playback.done', async () => {
  const ws = new FakeWebSocket();
  let recorded = null;
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    callId: 'call-no-playback-done',
    speech: { async transcribe() { return { text: '你好吗？' }; } },
    synthesis: {
      async *stream() { yield Buffer.from([1, 2, 3, 4]); },
    },
    hostCall: async (method, args) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') return { answer: '我很好，谢谢！', refusal: null, isStillWorking: false };
      if (method === 'recordVoiceCall') { recorded = args.record; return {}; }
      return {};
    },
  });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!ws.sent.some((e) => e.type === 'response.done')) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await session.close('hung-up');

  assert.ok(recorded, 'recordVoiceCall should be called on close');
  assert.deepEqual(
    recorded.turns.map((turn) => [turn.speaker, turn.text]),
    [
      ['user', '你好吗？'],
      ['assistant', '我很好，谢谢！'],
    ],
  );
});

test('VoiceSession saves partial spoken assistant text when interrupted mid-stream before nudge resolves', async () => {
  const ws = new FakeWebSocket();
  let emitEvent;
  let finishNudge;
  let recorded = null;
  const session = new VoiceSession({
    ws,
    agentId: 'bot-1',
    callId: 'call-mid-cancel',
    speech: { async transcribe() { return { text: '说点什么' }; } },
    synthesis: {
      async *stream(sentence) { yield Buffer.from(`pcm:${sentence}`); },
    },
    hostEvents: async ({ signal, onEvent }) => {
      emitEvent = onEvent;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
    hostCall: async (method, args) => {
      if (method === 'readVoiceCallSentMessages') return [];
      if (method === 'nudgeVoiceCall') return await new Promise((resolve) => { finishNudge = resolve; });
      if (method === 'recordVoiceCall') { recorded = args.record; return {}; }
      return {};
    },
  });

  session.speechStarted({ audioStartMs: 100 });
  session.speechEnded({ pcm: PCM_SAMPLE, audioEndMs: 300 });
  while (!finishNudge || !emitEvent) await new Promise((resolve) => setImmediate(resolve));

  const partial = '第一句话已经合成并开始播放了。'.repeat(12);
  const firstSentence = `${partial}第一句话已经合成并开始播放了。`;
  emitEvent({
    channel: 'voice-call-stream',
    payload: { agentId: 'bot-1', callId: 'call-mid-cancel', turnSeq: 1, type: 'text-delta', delta: firstSentence },
  });
  while (!ws.sent.some((e) => e.type === 'response.audio.delta')) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const closing = session.close('hung-up');
  finishNudge({ answer: `${firstSentence}未说完的后半句。`, refusal: null, isStillWorking: false });
  await closing;

  assert.ok(recorded, 'recordVoiceCall should be called on hang-up');
  assert.deepEqual(
    recorded.turns.map((turn) => [turn.speaker, turn.text]),
    [
      ['user', '说点什么'],
      ['assistant', partial],
    ],
  );
});

test('Voice.hasRecentCall tracks active and recently closed calls per device and agent', async () => {
  const { Voice } = await import('../server/voice.mjs');
  const voice = new Voice({
    config: { resolveSynthesisConfig() { return {}; } },
    speech: { publicConfig() { return { enabled: true }; } },
    synthesis: {},
    hostCall: async () => ({}),
    auth: { device() { return null; } },
    connections: { track() {} },
  });
  assert.equal(voice.hasRecentCall('dev-1', 'bot-1'), false);
  voice.recentCalls.set('dev-1:bot-1', { endedAtMs: null });
  assert.equal(voice.hasRecentCall('dev-1', 'bot-1'), true);
  assert.equal(voice.hasRecentCall('dev-1', 'bot-2'), false);
  voice.recentCalls.set('dev-1:bot-1', { endedAtMs: Date.now() - 5000 });
  assert.equal(voice.hasRecentCall('dev-1', 'bot-1', 60_000), true);
  voice.recentCalls.set('dev-1:bot-1', { endedAtMs: Date.now() - 90_000 });
  assert.equal(voice.hasRecentCall('dev-1', 'bot-1', 60_000), false);
});
