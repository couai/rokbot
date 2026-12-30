import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AudioWaveformBubble,
  audioPlaybackCoordinator,
  clearVoiceMemoTranscriptCache,
} from '@/components/chat/AudioWaveformBubble';
import { useTtsStore } from '@/lib/tts-player';
import { stopActiveVoiceReplay, toggleVoiceTurnReplay } from '@/lib/voice-replay';
import { api, TransportError } from '@/transport';

describe('Audio streaming playback (Web UI)', () => {
  const createdAudios: Array<{
    src: string;
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    onplaying: (() => void) | null;
    onended: (() => void) | null;
    onerror: (() => void) | null;
  }> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    createdAudios.length = 0;
    audioPlaybackCoordinator.reset();
    clearVoiceMemoTranscriptCache();
    useTtsStore.getState().stop();
    stopActiveVoiceReplay();

    class MockAudio {
      src: string;
      currentTime = 0;
      playbackRate = 1;
      onplaying: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onplay: (() => void) | null = null;
      pause = vi.fn();
      play = vi.fn().mockImplementation(async () => {
        this.onplaying?.();
      });

      constructor(src = '') {
        this.src = src;
        createdAudios.push(this);
      }
    }

    vi.stubGlobal('Audio', MockAudio);
  });

  afterEach(() => {
    stopActiveVoiceReplay();
    useTtsStore.getState().stop();
    audioPlaybackCoordinator.reset();
    clearVoiceMemoTranscriptCache();
    vi.unstubAllGlobals();
    cleanup();
  });

  it('auto-plays liveStreamUrl while synthesizing, keeps playing without swapping when src arrives mid-playback, and switches to src after ended', async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: true, configurable: true });
        this.dispatchEvent(new Event('pause'));
      });

    const liveUrl = '/local/voice/memo/stream?agentId=main&entryId=memo-live-1';
    const finalizedUrl = '/local/attachments/stream?agentId=main&path=voice-memo-1.mp3';
    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);

    const { rerender } = render(
      <AudioWaveformBubble
        src=""
        liveStreamUrl={liveUrl}
        audioStatus="synthesizing"
        name="memo.mp3"
        voiceMemo
        cacheKey="memo-live-1"
        lang="zh"
      />,
    );

    const audio = document.querySelector('audio')!;
    expect(audio).toBeTruthy();
    await waitFor(() => {
      expect(audio.getAttribute('src')).toBe(liveUrl);
      expect(playSpy).toHaveBeenCalledTimes(1);
    });

    // Finalized MP3 URL arrives while live stream is actively playing.
    rerender(
      <AudioWaveformBubble
        src={finalizedUrl}
        audioStatus="ready"
        name="memo.mp3"
        voiceMemo
        cacheKey="memo-live-1"
        lang="zh"
      />,
    );

    // Must NOT interrupt or swap <audio src> mid-playback.
    expect(audio.getAttribute('src')).toBe(liveUrl);
    expect(pauseSpy).not.toHaveBeenCalled();

    // Once the live stream ends, it switches cleanly to the finalized Range URL.
    await act(async () => {
      Object.defineProperty(audio, 'paused', { value: true, configurable: true });
      audio.dispatchEvent(new Event('ended'));
    });

    await waitFor(() => {
      expect(audio.getAttribute('src')).toBe(finalizedUrl);
    });

    // Subsequent click plays the finalized URL.
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    await waitFor(() => {
      expect(audio.getAttribute('src')).toBe(finalizedUrl);
      expect(playSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('useTtsStore.startReadAloud prefers createSpeechStream and falls back to synthesizeSpeech on 404', async () => {
    const assetSpy = vi.spyOn(api.transport, 'assetUrl').mockImplementation((p) => `https://host.test${p}`);
    const streamSpy = vi
      .spyOn(api, 'createSpeechStream')
      .mockResolvedValueOnce({
        ok: true,
        streamUrl: '/local/audio/speech/stream?ticket=abc',
        mimeType: 'audio/mpeg',
      })
      .mockRejectedValueOnce(new TransportError('Not Found', 404));
    const legacySpy = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue({
      audio: btoa('fake-mp3-bytes'),
      mimeType: 'audio/mpeg',
    });

    await useTtsStore.getState().startReadAloud('main', 'entry-1', 'Hello streaming read aloud');
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(legacySpy).not.toHaveBeenCalled();
    expect(assetSpy).toHaveBeenCalledWith('/local/audio/speech/stream?ticket=abc');
    expect(createdAudios[0]?.src).toBe('https://host.test/local/audio/speech/stream?ticket=abc');
    expect(useTtsStore.getState().status).toBe('playing');

    useTtsStore.getState().stop();

    // Legacy Host returns 404 -> falls back to synthesizeSpeech
    await useTtsStore.getState().startReadAloud('main', 'entry-2', 'Fallback text');
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(legacySpy).toHaveBeenCalledTimes(1);
    expect(createdAudios[1]?.src.startsWith('data:audio/mpeg;base64,')).toBe(true);
    expect(useTtsStore.getState().status).toBe('playing');
  });

  it('toggleVoiceTurnReplay prefers createVoiceReplayStream, falls back on legacy 404, and does NOT fall back on 404 cache_expired', async () => {
    vi.spyOn(api.transport, 'assetUrl').mockImplementation((p) => `https://host.test${p}`);
    const streamSpy = vi
      .spyOn(api, 'createVoiceReplayStream')
      .mockResolvedValueOnce({
        ok: true,
        streamUrl: '/local/voice/replay/stream?ticket=r1',
        mimeType: 'audio/mpeg',
      })
      .mockRejectedValueOnce(new TransportError('Not Found', 404))
      .mockRejectedValueOnce(
        new TransportError('Audio cache expired', 404, {
          code: 'cache_expired',
          body: { ok: false, error: 'Audio cache expired', code: 'cache_expired' },
        }),
      );
    const legacySpy = vi.spyOn(api, 'replayVoiceTurn').mockResolvedValue({
      ok: true,
      audioBase64: btoa('legacy-wav'),
      audio: btoa('legacy-wav'),
      mimeType: 'audio/wav',
    });

    const updates1: Array<{ state: string; errorCode?: number }> = [];
    await toggleVoiceTurnReplay({
      turnKey: 'turn-1',
      agentId: 'main',
      speaker: 'assistant',
      text: 'Streaming turn',
      onUpdate: (u) => updates1.push(u),
    });
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(legacySpy).not.toHaveBeenCalled();
    expect(createdAudios[0]?.src).toBe('https://host.test/local/voice/replay/stream?ticket=r1');
    expect(updates1.some((u) => u.state === 'playing')).toBe(true);
    stopActiveVoiceReplay();

    // Legacy 404 (route missing) -> falls back to replayVoiceTurn
    const updates2: Array<{ state: string; errorCode?: number }> = [];
    await toggleVoiceTurnReplay({
      turnKey: 'turn-2',
      agentId: 'main',
      speaker: 'assistant',
      text: 'Legacy fallback turn',
      onUpdate: (u) => updates2.push(u),
    });
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(legacySpy).toHaveBeenCalledTimes(1);
    expect(updates2.some((u) => u.state === 'playing')).toBe(true);
    stopActiveVoiceReplay();

    // 404 cache_expired -> must NOT fall back to replayVoiceTurn
    const updates3: Array<{ state: string; errorCode?: number }> = [];
    await toggleVoiceTurnReplay({
      turnKey: 'turn-3',
      agentId: 'main',
      speaker: 'user',
      text: 'Expired user audio',
      onUpdate: (u) => updates3.push(u),
    });
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(legacySpy).toHaveBeenCalledTimes(1);
    expect(updates3[updates3.length - 1]?.state).toBe('error');
    expect(updates3[updates3.length - 1]?.errorCode).toBe(404);
  });
});
