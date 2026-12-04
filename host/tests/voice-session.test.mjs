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
