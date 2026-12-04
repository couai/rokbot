import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVoiceCallTurnPrompt,
  emitActiveVoiceCallDelta,
  extractVoiceCallAnswer,
  runLocalVoiceCallNudge,
  subscribeVoiceCallStream,
  VOICE_CALL_STREAM_CHANNEL,
  withLocalVoiceCall,
} from '../runtime/local-voice-call.mjs';
import { VOICE_CALL_REQUEST_SOURCE } from '../runtime/turn-continuity.mjs';

function makeHarness({
  runImpl,
  isGroup = false,
  isLocalWorkAllowed = true,
  pauseOwner = null,
  deleted = false,
  gone = false,
  useExclusiveQueue = true,
} = {}) {
  const calls = [];
  const emittedUpdates = [];
  const lifecycleEvents = [];
  const session = { id: 'bot-1' };
  const runner = {
    async run(prompt, options, scope) {
      calls.push({ prompt, options, scope });
      return runImpl ? await runImpl(prompt, options, scope) : { text: 'Plain reply', sentMessageCount: 0 };
    },
  };
  let queue = Promise.resolve();
  const tm = {
    disposed: false,
    hostLog: () => {},
    getPauseState: () => (pauseOwner ? { owner: pauseOwner } : null),
    roster: {
      listAgentsSync: () => [{ id: 'bot-1', isGroup }],
      emitAgentUpdate: async (id) => { emittedUpdates.push(id); },
    },
    sessions: {
      deletedAgentIds: new Set(deleted ? ['bot-1'] : []),
      isAgentGone: (id) => gone && id === 'bot-1',
      async leaseBackgroundSession(id) {
        assert.equal(id, 'bot-1');
        return { session, [Symbol.dispose]() { lifecycleEvents.push('disposed'); } };
      },
    },
    ensureRunnerRegistry: () => ({
      getRunner(s) {
        assert.equal(s, session);
        return runner;
      },
    }),
    runLifecycle: {
      beginSessionRun(s) { lifecycleEvents.push(`begin:${s.id}`); },
      endSessionRun(s) { lifecycleEvents.push(`end:${s.id}`); },
      ...(useExclusiveQueue
        ? {
            enqueueExclusiveRun(id, task, meta) {
              lifecycleEvents.push(`enqueue:${id}:${meta.lane}:${meta.source}`);
              const run = queue.then(() => task());
              queue = run.catch(() => {});
              return run;
            },
          }
        : {}),
    },
  };
  const runtimeCtx = {
    extensions: (id) => (id === 'turn-execution' ? { isLocalWorkAllowed } : undefined),
  };
  return { tm, runtimeCtx, calls, emittedUpdates, lifecycleEvents };
}

test('buildVoiceCallTurnPrompt includes voice-call framing and recent prior turns without duplicating current request', () => {
  const prompt = buildVoiceCallTurnPrompt({
    callId: 'call-9',
    request: 'How is the build?',
    spokenTurns: ['Hello', 'Check CI', 'How is the build?'],
  });
  assert.match(prompt, /\[Voice call call-9\]/);
  assert.match(prompt, /user's active voice call request while the caller is on the line/);
  assert.match(prompt, /Earlier spoken requests on this call:\n- Hello\n- Check CI/);
  assert.match(prompt, /Caller just said: How is the build\?/);
});

test('extractVoiceCallAnswer handles plain text, trailing text after SendToUser, and aborted turns', () => {
  assert.equal(extractVoiceCallAnswer({ text: '  Hi there  ', sentMessageCount: 0 }), 'Hi there');
  assert.equal(extractVoiceCallAnswer({ text: 'Progress\nFinal', trailingAssistantText: '  Final  ', sentMessageCount: 1 }), 'Final');
  assert.equal(extractVoiceCallAnswer({ text: 'Progress', trailingAssistantText: '', sentMessageCount: 1 }), '');
  assert.equal(extractVoiceCallAnswer({ text: 'Ignored', aborted: true }), '');
  assert.equal(extractVoiceCallAnswer({ text: 'Ignored', pausedForUpgrade: true }), '');
});

test('runLocalVoiceCallNudge executes locally with voice-call requestSource and returns plain answer', async () => {
  const { tm, runtimeCtx, calls, emittedUpdates, lifecycleEvents } = makeHarness({
    runImpl: async () => ({ text: '  Yes, I hear you clearly.  ', sentMessageCount: 0 }),
  });
  const reply = await runLocalVoiceCallNudge(tm, runtimeCtx, {
    id: 'bot-1',
    callId: 'call-1',
    request: 'Can you hear me?',
    spokenTurns: ['Can you hear me?'],
  });
  assert.deepEqual(reply, { answer: 'Yes, I hear you clearly.', refusal: null, isStillWorking: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.hidden, true);
  assert.equal(calls[0].options.isSilenceAllowed, true);
  assert.equal(calls[0].options.agentId, 'bot-1');
  assert.equal(calls[0].options.requestSource, VOICE_CALL_REQUEST_SOURCE);
  assert.deepEqual(emittedUpdates, ['bot-1']);
  assert.deepEqual(lifecycleEvents, ['enqueue:bot-1:user:voice-call', 'begin:bot-1', 'end:bot-1', 'disposed']);
});

test('runLocalVoiceCallNudge refuses empty requests and unavailable/group/paused/aborted bots cleanly', async () => {
  const empty = await runLocalVoiceCallNudge(makeHarness().tm, makeHarness().runtimeCtx, { id: 'bot-1', callId: 'c', request: '   ' });
  assert.deepEqual(empty, { answer: null, refusal: 'empty-request', isStillWorking: false });

  for (const opts of [{ isGroup: true }, { isLocalWorkAllowed: false }, { pauseOwner: 'upgrade' }, { deleted: true }, { gone: true }]) {
    const h = makeHarness(opts);
    const res = await runLocalVoiceCallNudge(h.tm, h.runtimeCtx, { id: 'bot-1', callId: 'c', request: 'Hi' });
    assert.deepEqual(res, { answer: null, refusal: 'agent-unavailable', isStillWorking: false });
    assert.equal(h.calls.length, 0);
  }

  const aborted = makeHarness({ runImpl: async () => ({ text: 'partial', aborted: true }) });
  assert.deepEqual(
    await runLocalVoiceCallNudge(aborted.tm, aborted.runtimeCtx, { id: 'bot-1', callId: 'c', request: 'Hi' }),
    { answer: null, refusal: 'agent-unavailable', isStillWorking: false },
  );

  const silent = makeHarness({ runImpl: async () => ({ text: '', sentMessageCount: 1 }) });
  assert.deepEqual(
    await runLocalVoiceCallNudge(silent.tm, silent.runtimeCtx, { id: 'bot-1', callId: 'c', request: 'Hi' }),
    { answer: null, refusal: null, isStillWorking: false },
  );
});

test('runLocalVoiceCallNudge serializes concurrent voice calls via enqueueExclusiveRun', async () => {
  const order = [];
  let releaseFirst;
  const h = makeHarness({
    runImpl: async (prompt) => {
      if (prompt.includes('First')) {
        order.push('start-1');
        await new Promise((r) => { releaseFirst = r; });
        order.push('end-1');
        return { text: 'One', sentMessageCount: 0 };
      }
      order.push('start-2');
      order.push('end-2');
      return { text: 'Two', sentMessageCount: 0 };
    },
  });
  const first = runLocalVoiceCallNudge(h.tm, h.runtimeCtx, { id: 'bot-1', callId: 'c', request: 'First' });
  while (!releaseFirst) await new Promise((r) => setImmediate(r));
  const second = runLocalVoiceCallNudge(h.tm, h.runtimeCtx, { id: 'bot-1', callId: 'c', request: 'Second' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['start-1']);
  releaseFirst();
  assert.equal((await first).answer, 'One');
  assert.equal((await second).answer, 'Two');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('withLocalVoiceCall intercepts local bots and delegates server-proxied bots to original API', async () => {
  const h = makeHarness({ runImpl: async () => ({ text: 'Local answer', sentMessageCount: 0 }) });
  const upstreamCalls = [];
  const wrapped = withLocalVoiceCall(
    {
      async nudgeVoiceCall(args) {
        upstreamCalls.push(args);
        return { kind: 'accepted' };
      },
    },
    {
      transcript: h.tm,
      hostExtensions: {
        api: (id) => {
          if (id === 'server-agent-proxy') return { isProxiedAgent: (agentId) => agentId === 'cloud-bot' };
          return h.runtimeCtx.extensions(id);
        },
      },
    },
  );

  assert.deepEqual(
    await wrapped.nudgeVoiceCall({ id: 'bot-1', callId: 'c', request: 'Hi' }),
    { answer: 'Local answer', refusal: null, isStillWorking: false },
  );
  assert.equal(upstreamCalls.length, 0);

  assert.deepEqual(
    await wrapped.nudgeVoiceCall({ id: 'cloud-bot', callId: 'c', request: 'Hi' }),
    { kind: 'accepted' },
  );
  assert.equal(upstreamCalls.length, 1);
});

test('runLocalVoiceCallNudge emits real-time text-delta and done frames via subscribeVoiceCallStream', async t => {
  const events = [];
  const unsub = subscribeVoiceCallStream((frame) => events.push(frame));
  t.after(unsub);
  const h = makeHarness({
    runImpl: async () => {
      emitActiveVoiceCallDelta('你好，');
      emitActiveVoiceCallDelta('我可以听见。');
      return { text: '你好，我可以听见。', sentMessageCount: 0 };
    },
  });
  await runLocalVoiceCallNudge(h.tm, h.runtimeCtx, {
    id: 'bot-1',
    callId: 'call-stream',
    request: '听得见吗',
    spokenTurns: ['听得见吗'],
  });
  assert.deepEqual(events, [
    { channel: VOICE_CALL_STREAM_CHANNEL, payload: { agentId: 'bot-1', callId: 'call-stream', turnSeq: 1, seq: 1, type: 'text-delta', delta: '你好，' } },
    { channel: VOICE_CALL_STREAM_CHANNEL, payload: { agentId: 'bot-1', callId: 'call-stream', turnSeq: 1, seq: 2, type: 'text-delta', delta: '我可以听见。' } },
    { channel: VOICE_CALL_STREAM_CHANNEL, payload: { agentId: 'bot-1', callId: 'call-stream', turnSeq: 1, seq: 3, type: 'done' } },
  ]);
});
