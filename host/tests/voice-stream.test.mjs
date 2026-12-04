import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { scopeEventFrame } from '../server/event-frame-filter.mjs';
import { normalizeAsrPcm, VoiceActivity } from '../server/voice-audio.mjs';
import { VoiceOnset } from '../server/voice-onset.mjs';
import { createVoiceSynthesisPipeline, VoiceSentenceChunker } from '../server/voice-stream.mjs';

const require = createRequire(import.meta.url);
const { patchVoiceMicAgcInTarget } = require('../../mac/clients/desktop/voice-mic-agc.cjs');

test('VoiceSentenceChunker keeps normal replies in one TTS call and splits long replies at sentence boundaries', () => {
  const chunker = new VoiceSentenceChunker();
  // Conversational replies under 180 chars do not split across TTS calls (prevents neural voice timbre drift).
  assert.deepEqual(chunker.push('我这边没法听到自己的声音，所以也不确定为什么刚才会变。'), []);
  assert.deepEqual(chunker.push('多半是语音通道用了不同的合成设置或者网络有点波动。'), []);
  const flushed = chunker.flush();
  assert.deepEqual(flushed, ['我这边没法听到自己的声音，所以也不确定为什么刚才会变。多半是语音通道用了不同的合成设置或者网络有点波动。']);

  // Long replies >= 180 chars still stream incrementally on strong sentence boundaries.
  const longChunker = new VoiceSentenceChunker();
  const baseUnit = '这是测试长回复流式切分效果的完整说明文本用来验证达到一百八十字以后就会在句末自动切出第一段语音并且前面的日常短对话全部保持同一声线连贯不变。';
  const part1 = baseUnit.repeat(3); // 73 * 3 = 219 chars (>= 180)
  const tailSentence = '这一句用来触发收尾。';
  const segs = longChunker.push(part1 + tailSentence);
  assert.deepEqual(segs, [part1]);
  assert.deepEqual(longChunker.flush(), [tailSentence]);
  assert.deepEqual(longChunker.push('   ...   '), []);
  assert.deepEqual(longChunker.flush(), []);
});

test('VoiceSentenceChunker hard-splits very long unpunctuated clauses at 320 chars and skips punctuation-only tails', () => {
  const chunker = new VoiceSentenceChunker();
  const longStart = '这是一段没有标点符号的长文本用于验证在极端情况下达到三百二十字阈值会自动安全切分不会一直等待句末标点从而保持语音通话流畅输出'.repeat(6);
  const segments = chunker.push(longStart);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].length, 320);
  const tail = chunker.flush();
  assert.equal(tail.length, 1);
  assert.equal(segments[0] + tail[0], longStart);
});

test('createVoiceSynthesisPipeline prefetches the next sentence while streaming the current one in order', async () => {
  const started = [];
  const emitted = [];
  let releaseFirst;
  const controller = new AbortController();

  const pipeline = createVoiceSynthesisPipeline({
    signal: controller.signal,
    prefetch: 1,
    async *synthesize(sentence) {
      started.push(sentence);
      if (sentence === 'First sentence.') {
        yield Buffer.from('1a');
        await new Promise((resolve) => { releaseFirst = resolve; });
        yield Buffer.from('1b');
      } else {
        yield Buffer.from('2a');
      }
    },
    onChunk(chunk, sentence) {
      emitted.push(`${sentence}:${chunk.toString()}`);
    },
  });

  pipeline.push('First sentence.');
  pipeline.push('Second sentence.');
  while (!releaseFirst) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Second sentence synthesis started while first sentence is still mid-stream,
  // yet its chunks wait behind the first sentence.
  assert.deepEqual(started, ['First sentence.', 'Second sentence.']);
  assert.deepEqual(emitted, ['First sentence.:1a']);

  releaseFirst();
  await pipeline.finish();
  assert.deepEqual(emitted, ['First sentence.:1a', 'First sentence.:1b', 'Second sentence.:2a']);
});

test('createVoiceSynthesisPipeline aborts pending and active syntheses cleanly', async () => {
  const controller = new AbortController();
  let abortedObserved = false;
  const pipeline = createVoiceSynthesisPipeline({
    signal: controller.signal,
    async *synthesize(_sentence, sig) {
      yield Buffer.from('head');
      await new Promise((resolve) => {
        sig.addEventListener('abort', () => { abortedObserved = true; resolve(); }, { once: true });
      });
    },
    onChunk() {},
  });
  pipeline.push('Speak forever.');
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(new DOMException('Stopped', 'AbortError'));
  await pipeline.finish();
  assert.equal(abortedObserved, true);
});

test('scopeEventFrame drops internal voice-call-stream events for all clients', () => {
  const frame = {
    channel: 'voice-call-stream',
    payload: { agentId: 'bot-1', callId: 'call-1', turnSeq: 1, seq: 1, type: 'text-delta', delta: 'hello' },
  };
  assert.equal(scopeEventFrame(frame, { canAccess: () => true, isPrimary: true }), null);
  assert.equal(scopeEventFrame(frame, { canAccess: () => true, isPrimary: false }), null);
});

test('VoiceActivity applies 2x detection gain to analysisFrame while keeping committed PCM unmodified', () => {
  let starts = 0;
  let committed = null;
  const vad = new VoiceActivity({
    onStart: () => { starts += 1; },
    onEnd: ({ pcm }) => { committed = pcm; },
  });
  // Stub WebRTC detector so unit test deterministically exercises the RMS gate + analysisFrame gain.
  let maxAnalyzed = 0;
  vad.detector = {
    processFrame(frame) {
      for (let i = 0; i < frame.length; i++) maxAnalyzed = Math.max(maxAnalyzed, Math.abs(frame[i]));
      return 1; // VADEvent.VOICE
    },
    destroy() {},
  };
  try {
    // 0.3s silence + 0.5s speech at ~RMS 110 (peak 155) + 1.0s silence (> 850ms cutoff)
    const silence = (sec) => Buffer.alloc(Math.round(24000 * sec) * 2);
    const speech = Buffer.alloc(24000 * 2 * 0.5);
    const peakInput = 155;
    for (let i = 0; i < speech.length / 2; i++) {
      speech.writeInt16LE(Math.round(peakInput * Math.sin(2 * Math.PI * 220 * (i / 24000))), i * 2);
    }
    vad.append(Buffer.concat([silence(0.3), speech, silence(1.0)]));
    assert.equal(starts, 1);
    assert.equal(maxAnalyzed, peakInput * 2);
    assert.ok(committed && committed.length > 0);
    let maxCommittedSample = 0;
    for (let i = 0; i < committed.length; i += 2) {
      maxCommittedSample = Math.max(maxCommittedSample, Math.abs(committed.readInt16LE(i)));
    }
    assert.equal(maxCommittedSample, peakInput);
  } finally {
    vad.close();
  }
});

test('VoiceActivity bridges a brief 0.35s pause and commits cleanly after 1.0s trailing silence', () => {
  let starts = 0;
  const commits = [];
  const vad = new VoiceActivity({
    onStart: () => { starts += 1; },
    onEnd: ({ pcm }) => { commits.push(pcm); },
  });
  try {
    const tone = (sec, amp = 1000) => {
      const buf = Buffer.alloc(Math.round(24000 * sec) * 2);
      for (let i = 0; i < buf.length / 2; i++) {
        buf.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * 260 * (i / 24000))), i * 2);
      }
      return buf;
    };
    const silence = (sec) => Buffer.alloc(Math.round(24000 * sec) * 2);
    vad.append(Buffer.concat([silence(0.2), tone(0.5), silence(0.35), tone(0.5), silence(1.0)]));
    assert.equal(starts, 1);
    assert.equal(commits.length, 1);
  } finally {
    vad.close();
  }
});

test('normalizeAsrPcm gently lifts quiet non-AGC speech without clipping and leaves AGC/normal loudness intact', () => {
  const quiet = Buffer.alloc(2400 * 2);
  for (let i = 0; i < quiet.length / 2; i++) {
    const amp = i === 100 ? 1500 : 113; // ~RMS 80..90 with a minor transient
    quiet.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * 220 * (i / 24000))), i * 2);
  }
  const boosted = normalizeAsrPcm(quiet);
  assert.notEqual(boosted, quiet);
  let boostedPeak = 0;
  let boostedSq = 0;
  for (let i = 0; i < boosted.length; i += 2) {
    const s = boosted.readInt16LE(i);
    boostedPeak = Math.max(boostedPeak, Math.abs(s));
    boostedSq += s * s;
  }
  const boostedRms = Math.sqrt(boostedSq / (boosted.length / 2));
  assert.ok(boostedRms > 200 && boostedRms < 600, `expected 200 < boosted RMS < 600, got ${boostedRms}`);
  assert.ok(boostedPeak <= 24000, `expected peak <= 24000, got ${boostedPeak}`);

  const agcNormal = Buffer.alloc(2400 * 2);
  for (let i = 0; i < agcNormal.length / 2; i++) {
    agcNormal.writeInt16LE(Math.round(1400 * Math.sin(2 * Math.PI * 220 * (i / 24000))), i * 2);
  }
  assert.equal(normalizeAsrPcm(agcNormal), agcNormal);
});

test('patchVoiceMicAgcInTarget defaults voice-call getUserMedia to autoGainControl: true without overriding false or unrelated calls', () => {
  const seen = [];
  const target = {
    navigator: {
      mediaDevices: {
        getUserMedia(constraints) { seen.push(constraints); return Promise.resolve(constraints); },
      },
    },
  };
  assert.equal(patchVoiceMicAgcInTarget(target), true);
  assert.equal(patchVoiceMicAgcInTarget(target), false); // idempotent

  // Voice call constraint: echoCancellation: true with omitted autoGainControl
  target.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  assert.equal(seen[0].audio.autoGainControl, true);

  // Explicit false is respected
  target.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, autoGainControl: false } });
  assert.equal(seen[1].audio.autoGainControl, false);

  // Unrelated / boolean audio constraints pass through untouched
  target.navigator.mediaDevices.getUserMedia({ audio: true });
  assert.deepEqual(seen[2], { audio: true });
});

test('VoiceActivity does not false-trigger on low-level ambient noise (~RMS 18)', () => {
  let starts = 0;
  const vad = new VoiceActivity({
    onStart: () => { starts += 1; },
  });
  try {
    const noise = Buffer.alloc(24000 * 2 * 1.5);
    for (let i = 0; i < noise.length / 2; i++) {
      const val = Math.round(25 * Math.sin(2 * Math.PI * 180 * (i / 24000)));
      noise.writeInt16LE(val, i * 2);
    }
    vad.append(noise);
    assert.equal(starts, 0);
  } finally {
    vad.close();
  }
});

test('VoiceOnset tolerates brief AEC3/syllable dips during barge-in and keeps idle strict', () => {
  // Non-buffered barge-in (onsetMs = 240): 120 ms voiced + 60 ms dip + 120 ms voiced confirms.
  const bargeIn = new VoiceOnset();
  let last;
  for (let i = 0; i < 6; i++) last = bargeIn.push(true, { buffered: false, onsetMs: 240 });
  assert.equal(last.confirmed, false);
  for (let i = 0; i < 3; i++) last = bargeIn.push(false, { buffered: false, onsetMs: 240 });
  assert.equal(last.confirmed, false);
  assert.equal(last.rejected, undefined);
  for (let i = 0; i < 6; i++) last = bargeIn.push(true, { buffered: false, onsetMs: 240 });
  assert.equal(last.confirmed, true);

  // Non-buffered barge-in rejects after 140 ms (7 frames) continuous gap.
  const gapped = new VoiceOnset();
  for (let i = 0; i < 6; i++) gapped.push(true, { buffered: false, onsetMs: 240 });
  for (let i = 0; i < 7; i++) last = gapped.push(false, { buffered: false, onsetMs: 240 });
  assert.ok(last.rejected);
  assert.equal(gapped.pending, null);

  // Idle onsetMs = 120 still resets on a single unvoiced frame.
  const idle = new VoiceOnset();
  idle.push(true, { buffered: false, onsetMs: 120 });
  last = idle.push(false, { buffered: false, onsetMs: 120 });
  assert.ok(last.rejected);
  assert.equal(idle.pending, null);

  // Buffered barge-in (Android native-aec3-buffered-v1) confirms at 360 ms voiced / 420 ms span.
  const buffered = new VoiceOnset();
  for (let i = 0; i < 18; i++) buffered.push(true, { buffered: true, onsetMs: 400 });
  for (let i = 0; i < 2; i++) last = buffered.push(false, { buffered: true, onsetMs: 400 });
  assert.equal(last.confirmed, false);
  last = buffered.push(true, { buffered: true, onsetMs: 400 });
  assert.equal(last.confirmed, true);
});
