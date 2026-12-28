import { describe, expect, it } from 'vitest';
import { VoiceResponse } from '../src/server/voice-playback.js';
import { normalizeVoiceSidecarMessages, VoiceSidecarState, type VoiceCallTurnInput } from '../src/kernel/voice-tools.js';

describe('voice playback context', () => {
  it('uses real segment lengths, corrects cancel with client playback, and never lengthens a prior cutoff', () => {
    const response = new VoiceResponse();
    const turn: VoiceCallTurnInput = { speaker: 'assistant', text: 'First. 第二句未播放' };
    for (const [text, ms] of [['First.', 100], ['第二句未播放', 600]] as const) {
      response.beginSegment(text, 2000);
      response.addSegmentAudio(ms);
      response.endSegment();
    }
    response.sent(700);
    response.attachReceipt(turn);
    response.completed = true;
    response.interrupt();
    response.interrupt(300);
    expect(turn.modelFacingText).toBe('First. 第二 [interrupted]');
    response.interrupt(700);
    expect(turn.modelFacingText).toBe('First. 第二 [interrupted]');
    response.interrupt(0);
    expect(turn.modelFacingText).toBe('[interrupted]');
    expect(turn.text).toBe('First. 第二句未播放');
  });

  it('clips a streaming segment to emitted PCM even if the provider buffered the rest', () => {
    const response = new VoiceResponse();
    const turn: VoiceCallTurnInput = { speaker: 'assistant', text: 'A🌳B未听' };
    response.beginSegment(turn.text, 1000);
    response.addSegmentAudio(500);
    response.sent(400);
    response.interrupt(4000);
    response.attachReceipt(turn);
    expect(turn.modelFacingText).toBe('A🌳 [interrupted]');
    expect(response.abortController.signal.aborted).toBe(true);
    const silent = new VoiceResponse();
    silent.beginSegment(turn.text, 1000);
    silent.addSegmentAudio(500);
    silent.interrupt(500);
    silent.attachReceipt(turn);
    expect(turn.modelFacingText).toBe('[interrupted]');
  });

  it('preserves a merged user prefix with live screen pixels and releases them on screen clear', () => {
    const session = new VoiceSidecarState();
    const voicePrompt = '[Voice call — live voice]\nCaller just said: read it';
    const images = [{ mimeType: 'image/jpeg', base64: 'c2NyZWVu' }];
    const caller: VoiceCallTurnInput = { speaker: 'user', text: 'read it' };
    const options = {
      session, modelSupportsVision: true,
      rawMessages: [{ role: 'user' as const, content: 'chat context' }],
    };
    const first = normalizeVoiceSidecarMessages({ ...options, voicePrompt, visionImages: images });
    session.remember(caller, voicePrompt, images);
    const priorCallTurns: VoiceCallTurnInput[] = [caller,
      { speaker: 'assistant', text: 'unplayed tail', modelFacingText: '[interrupted]' }];
    const next = () => normalizeVoiceSidecarMessages({ ...options, priorCallTurns, voicePrompt: 'next' });
    expect(next().slice(0, first.length)).toEqual(first);
    expect(JSON.stringify(next())).not.toContain('unplayed tail');
    session.clearFrames();
    expect(JSON.stringify(next())).not.toContain('c2NyZWVu');
  });
});
