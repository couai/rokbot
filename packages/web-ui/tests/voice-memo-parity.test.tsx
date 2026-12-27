import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AudioWaveformBubble,
  audioPlaybackCoordinator,
  buildTranscriptSeekTokens,
  clearVoiceMemoTranscriptCache,
  estimateSpokenDurationMs,
  resolveActiveTranscriptTokenIndex,
  type VoiceMemoTranscriptResult,
} from '@/components/chat/AudioWaveformBubble';

describe('VoiceMemo Android parity (Desktop/Web UI)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    audioPlaybackCoordinator.reset();
    clearVoiceMemoTranscriptCache();
  });

  afterEach(() => {
    audioPlaybackCoordinator.reset();
    clearVoiceMemoTranscriptCache();
    cleanup();
  });

  it('toggles inline transcript card on waveform tap without Captions button or modal, and ignores drag', () => {
    render(
      <AudioWaveformBubble
        src="/audio/memo.mp3"
        name="memo.mp3"
        voiceMemo
        transcript="[轻快]好，长句来了。"
        lang="zh"
      />,
    );

    expect(screen.queryByTestId('voice-memo-karaoke-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('voice-memo-karaoke-view')).not.toBeInTheDocument();

    const track = screen.getByTestId('waveform-scrub-track');

    // Horizontal drag >= 6px scrubs without toggling inline transcript
    fireEvent(track, new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
    fireEvent(track, new MouseEvent('pointermove', { bubbles: true, clientX: 40, clientY: 10 }));
    fireEvent(track, new MouseEvent('pointerup', { bubbles: true, clientX: 40, clientY: 10 }));
    fireEvent.click(track);
    expect(screen.queryByTestId('voice-memo-karaoke-view')).not.toBeInTheDocument();

    // Clean click expands and collapses the inline transcript card
    fireEvent.click(track);
    expect(screen.getByTestId('voice-memo-karaoke-view')).toBeInTheDocument();
    expect(screen.getByTestId('voice-memo-inline-ready')).toHaveTextContent('[轻快]好，长句来了。');
    expect(screen.queryByTestId('voice-memo-transcript-modal')).not.toBeInTheDocument();

    fireEvent.click(track);
    expect(screen.queryByTestId('voice-memo-karaoke-view')).not.toBeInTheDocument();
  });

  it('supports all 4 inline transcript states: loading, failed + retry -> ready + copy, and gone', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    let resolveFirst!: (val: VoiceMemoTranscriptResult) => void;
    const requester = vi
      .fn<() => Promise<VoiceMemoTranscriptResult>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ state: 'ready', transcript: 'Recovered transcript text' });

    const { rerender } = render(
      <AudioWaveformBubble
        src="/audio/ondemand.mp3"
        name="ondemand.mp3"
        cacheKey="bot-1:/audio/ondemand.mp3"
        voiceMemo
        onRequestTranscript={requester}
        lang="en"
      />,
    );

    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    expect(screen.getByTestId('voice-memo-inline-loading')).toBeInTheDocument();

    await act(async () => {
      resolveFirst({ state: 'failed', error: 'Temporary failure' });
    });
    expect(screen.getByTestId('voice-memo-inline-failed')).toHaveTextContent('Temporary failure');

    fireEvent.click(screen.getByTestId('voice-memo-inline-retry'));
    await waitFor(() => expect(screen.getByTestId('voice-memo-inline-ready')).toBeInTheDocument());
    expect(screen.getByTestId('voice-memo-inline-ready')).toHaveTextContent(
      'Recovered transcript text',
    );

    fireEvent.click(screen.getByTestId('voice-memo-inline-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Recovered transcript text'));

    // Gone state when no transcript & no requester
    rerender(
      <AudioWaveformBubble
        src="/audio/gone.mp3"
        name="gone.mp3"
        cacheKey="bot-1:/audio/gone.mp3"
        voiceMemo
        lang="en"
      />,
    );
    expect(screen.getByTestId('voice-memo-inline-gone')).toBeInTheDocument();
  });

  it('seeks and starts playback when clicking a transcript word, and suppresses seek when text is selected', () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });

    const text = 'Alpha beta gamma delta';
    render(
      <AudioWaveformBubble
        src="/audio/seek.mp3"
        name="seek.mp3"
        voiceMemo
        transcript={text}
        durationMs={10_000}
        lang="en"
      />,
    );

    const audio = document.querySelector('audio')!;
    Object.defineProperty(audio, 'paused', { value: true, configurable: true });
    Object.defineProperty(audio, 'duration', { value: 10, configurable: true });

    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    const tokens = buildTranscriptSeekTokens(text).filter((t) => t.tokenIdx >= 0);
    const targetTok = tokens[2]!;

    // Selecting text suppresses click-to-seek
    const getSelectionSpy = vi
      .spyOn(window, 'getSelection')
      .mockReturnValue({ toString: () => 'beta gamma' } as Selection);
    const targetEl = screen.getByTestId(`karaoke-word-${targetTok.tokenIdx}`);
    fireEvent.click(targetEl);
    expect(playSpy).not.toHaveBeenCalled();

    // Dismissing an existing selection (non-empty at mousedown, cleared by click) must NOT seek
    getSelectionSpy.mockReturnValue({ toString: () => 'beta gamma' } as Selection);
    fireEvent.mouseDown(targetEl);
    getSelectionSpy.mockReturnValue({ toString: () => '' } as Selection);
    fireEvent.mouseUp(targetEl);
    fireEvent.click(targetEl);
    expect(playSpy).not.toHaveBeenCalled();

    // Double-click (detail >= 2) must NOT trigger seek
    fireEvent.mouseDown(targetEl);
    fireEvent.mouseUp(targetEl);
    fireEvent.click(targetEl, { detail: 2 });
    expect(playSpy).not.toHaveBeenCalled();

    // Clean single click seeks to target startFraction * duration and starts playback
    fireEvent.mouseDown(targetEl);
    fireEvent.mouseUp(targetEl);
    fireEvent.click(targetEl, { detail: 1 });
    expect(audio.currentTime).toBeCloseTo(targetTok.startFraction * 10, 4);
    expect(playSpy).toHaveBeenCalledTimes(1);

    expect(resolveActiveTranscriptTokenIndex(tokens, targetTok.startFraction + 0.001)).toBe(
      targetTok.tokenIdx,
    );
  });

  it('estimates spoken duration fallback, highlights speed pill > 1x, and respects chronological sortOrder', () => {
    expect(estimateSpokenDurationMs('')).toBe(0);
    expect(estimateSpokenDurationMs('你好，这是一段测试语音')).toBeGreaterThanOrEqual(2000);

    const playCalls: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });

    // Register out of chronological order with explicit sortOrder
    render(
      <>
        <AudioWaveformBubble
          src="/audio/second.mp3"
          name="second.mp3"
          voiceMemo
          transcript="你好，这是第二条语音"
          sortOrder={200}
          lang="zh"
        />
        <AudioWaveformBubble
          src="/audio/first.mp3"
          name="first.mp3"
          voiceMemo
          transcript="你好，这是第一条语音"
          sortOrder={100}
          lang="zh"
        />
      </>,
    );

    // Timer must never be 0:00 thanks to estimateSpokenDurationMs
    const timers = screen.getAllByTestId('audio-waveform-timer');
    expect(timers[0]).not.toHaveTextContent('0:00');
    expect(timers[1]).not.toHaveTextContent('0:00');

    // Speed pill highlights when > 1x
    const speedBtn = screen.getAllByTestId('audio-waveform-speed-btn')[0]!;
    expect(speedBtn.className).not.toContain('bg-[var(--rok-text-primary)]/14');
    fireEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('1.5×');
    expect(speedBtn.className).toContain('bg-[var(--rok-text-primary)]/14');

    // Auto-play follows sortOrder (first -> second), not DOM/registration order
    const audios = Array.from(document.querySelectorAll('audio'));
    for (const a of audios) {
      Object.defineProperty(a, 'paused', { value: true, configurable: true });
    }
    const playBtns = screen.getAllByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtns[1]!); // first.mp3
    fireEvent.click(screen.getByTestId('voice-memo-autoplay-toggle'));

    act(() => {
      Object.defineProperty(audios[1]!, 'paused', { value: true, configurable: true });
      audios[1]!.dispatchEvent(new Event('ended'));
    });

    expect(playCalls).toEqual(['/audio/first.mp3', '/audio/second.mp3']);
  });

  it('waits while synthesizing, cancels on second click, never calls speechSynthesis, and auto-plays when src arrives', async () => {
    const speakSpy = vi.fn();
    Object.defineProperty(window, 'speechSynthesis', {
      value: { speak: speakSpy, cancel: vi.fn() },
      configurable: true,
    });
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });

    const { rerender } = render(
      <AudioWaveformBubble
        src=""
        name="voice-1.mp3"
        voiceMemo
        audioStatus="synthesizing"
        transcript="你好，正在后台合成语音"
        lang="zh"
      />,
    );

    // Honest synthesizing state: shows "合成中…" (no fake duration), bubble marked synthesizing, transcript expands on tap
    expect(screen.getByTestId('audio-waveform-bubble')).toHaveAttribute('data-synthesizing', 'true');
    expect(screen.getByTestId('audio-waveform-timer')).toHaveTextContent('合成中…');
    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    expect(screen.getByTestId('voice-memo-inline-ready')).toHaveTextContent('你好，正在后台合成语音');

    // Click play -> enters waiting spinner without invoking speechSynthesis
    const playBtn = screen.getByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtn);
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();
    expect(speakSpy).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();

    // Clicking play again cancels waiting
    fireEvent.click(playBtn);
    expect(screen.queryByTestId('audio-waveform-loading-spinner')).not.toBeInTheDocument();

    // Click play again to wait, then audio arrives -> auto-plays automatically
    fireEvent.click(playBtn);
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();

    rerender(
      <AudioWaveformBubble
        src="/audio/synthesized.mp3"
        name="voice-1.mp3"
        voiceMemo
        audioStatus="ready"
        transcript="你好，正在后台合成语音"
        durationMs={5000}
        lang="zh"
      />,
    );

    await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('audio-waveform-timer')).toHaveTextContent('0:05');
  });

  it('queues seek from transcript word tap while synthesizing, cancels waiting if another memo activates, and supports retry on failed synthesis', async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });

    const text = 'Alpha beta gamma delta';
    const tokens = buildTranscriptSeekTokens(text).filter((t) => t.tokenIdx >= 0);
    const targetTok = tokens[2]!;
    const retrySpy = vi.fn().mockResolvedValue(undefined);

    // 1. Transcript word tap while synthesizing queues seek ratio until src arrives
    const { rerender, unmount } = render(
      <AudioWaveformBubble
        src=""
        name="seek-synth.mp3"
        voiceMemo
        audioStatus="synthesizing"
        transcript={text}
        durationMs={10_000}
        lang="en"
      />,
    );
    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    fireEvent.click(screen.getByTestId(`karaoke-word-${targetTok.tokenIdx}`), { detail: 1 });
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();

    rerender(
      <AudioWaveformBubble
        src="/audio/seek-ready.mp3"
        name="seek-synth.mp3"
        voiceMemo
        audioStatus="ready"
        transcript={text}
        durationMs={10_000}
        lang="en"
      />,
    );
    const audio = document.querySelector('audio')!;
    Object.defineProperty(audio, 'duration', { value: 10, configurable: true });
    fireEvent.loadedMetadata(audio);
    await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(1));
    expect(audio.currentTime).toBeCloseTo(targetTok.startFraction * 10, 4);
    unmount();

    // 2. Switching playback to another memo cancels waiting so first memo does not hijack
    playSpy.mockClear();
    const { rerender: rerenderPair } = render(
      <>
        <AudioWaveformBubble
          src=""
          name="waiting.mp3"
          voiceMemo
          audioStatus="synthesizing"
          transcript="First waiting memo"
          lang="en"
        />
        <AudioWaveformBubble
          src="/audio/other.mp3"
          name="other.mp3"
          voiceMemo
          audioStatus="ready"
          transcript="Second ready memo"
          lang="en"
        />
      </>,
    );
    const pairPlayBtns = screen.getAllByTestId('audio-waveform-play-btn');
    fireEvent.click(pairPlayBtns[0]!);
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();

    fireEvent.click(pairPlayBtns[1]!);
    await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('audio-waveform-loading-spinner')).not.toBeInTheDocument();

    rerenderPair(
      <>
        <AudioWaveformBubble
          src="/audio/waiting-ready.mp3"
          name="waiting.mp3"
          voiceMemo
          audioStatus="ready"
          transcript="First waiting memo"
          lang="en"
        />
        <AudioWaveformBubble
          src="/audio/other.mp3"
          name="other.mp3"
          voiceMemo
          audioStatus="ready"
          transcript="Second ready memo"
          lang="en"
        />
      </>,
    );
    expect(playSpy).toHaveBeenCalledTimes(1);

    // 3. Failed state auto-expands transcript, shows --:-- timer, allows manual collapse, and retry invokes onRetrySynthesis
    rerenderPair(
      <AudioWaveformBubble
        src=""
        name="failed.mp3"
        voiceMemo
        audioStatus="failed"
        audioError="HTTP 401"
        transcript="Failed memo"
        onRetrySynthesis={retrySpy}
        lang="en"
      />,
    );
    expect(screen.getByTestId('audio-waveform-timer')).toHaveTextContent('--:--');
    expect(screen.getByTestId('voice-memo-karaoke-view')).toBeInTheDocument();
    expect(screen.getByTestId('voice-memo-inline-ready')).toHaveTextContent('Failed memo');
    // User can still manually collapse the auto-expanded transcript
    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    expect(screen.queryByTestId('voice-memo-karaoke-view')).not.toBeInTheDocument();

    expect(screen.getByTestId('voice-memo-error-row')).toHaveTextContent('Voice synthesis failed');
    fireEvent.click(screen.getByTestId('voice-memo-retry-btn'));
    await waitFor(() => expect(retrySpy).toHaveBeenCalledTimes(1));
  });
});
