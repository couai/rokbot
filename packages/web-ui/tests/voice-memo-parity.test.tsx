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
import { extractEntryAttachments } from '@/lib/entry-attachments';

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

  it('never calls speechSynthesis when audioStatus is omitted, waits on play/word-tap/auto-advance, and auto-plays when src arrives', async () => {
    const speakSpy = vi.fn();
    Object.defineProperty(window, 'speechSynthesis', {
      value: { speak: speakSpy, cancel: vi.fn() },
      configurable: true,
    });
    const playCalls: string[] = [];
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(function (this: HTMLMediaElement) {
        playCalls.push(this.getAttribute('src') ?? '');
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });

    const text = 'Alpha beta gamma delta';
    const tokens = buildTranscriptSeekTokens(text).filter((t) => t.tokenIdx >= 0);
    const targetTok = tokens[2]!;

    // 1. Omitted audioStatus + empty src -> shows Loading…, never speaks locally, cancels on second click
    const { rerender, unmount } = render(
      <AudioWaveformBubble
        src=""
        name="pending-no-status.mp3"
        voiceMemo
        transcript={text}
        lang="zh"
      />,
    );
    expect(screen.getByTestId('audio-waveform-bubble')).toHaveAttribute('data-audio-pending', 'true');
    expect(screen.getByTestId('audio-waveform-bubble')).not.toHaveAttribute('data-tts-fallback');
    expect(screen.getByTestId('audio-waveform-timer')).toHaveTextContent('加载中…');

    const playBtn = screen.getByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtn);
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();
    expect(speakSpy).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();

    // Second click cancels waiting
    fireEvent.click(playBtn);
    expect(screen.queryByTestId('audio-waveform-loading-spinner')).not.toBeInTheDocument();

    // 2. Transcript word tap while pending queues seek ratio and waits without calling speechSynthesis
    fireEvent.click(screen.getByTestId('waveform-scrub-track'));
    fireEvent.click(screen.getByTestId(`karaoke-word-${targetTok.tokenIdx}`), { detail: 1 });
    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();
    expect(speakSpy).not.toHaveBeenCalled();

    rerender(
      <AudioWaveformBubble
        src="/audio/late-ready.mp3"
        name="pending-no-status.mp3"
        voiceMemo
        transcript={text}
        durationMs={10_000}
        lang="zh"
      />,
    );
    const audio = document.querySelector('audio')!;
    Object.defineProperty(audio, 'duration', { value: 10, configurable: true });
    fireEvent.loadedMetadata(audio);
    await waitFor(() => expect(playCalls).toEqual(['/audio/late-ready.mp3']));
    expect(audio.currentTime).toBeCloseTo(targetTok.startFraction * 10, 4);
    expect(speakSpy).not.toHaveBeenCalled();
    unmount();
    audioPlaybackCoordinator.stopAll();

    // 3. Auto-play-next advancing into a pending memo (no audioStatus) waits without calling speechSynthesis
    playCalls.length = 0;
    const { rerender: rerenderChain } = render(
      <>
        <AudioWaveformBubble
          src="/audio/first-chain.mp3"
          name="first-chain.mp3"
          voiceMemo
          sortOrder={1}
          lang="en"
        />
        <AudioWaveformBubble
          src=""
          name="second-pending.mp3"
          voiceMemo
          transcript="Second pending memo"
          sortOrder={2}
          lang="en"
        />
      </>,
    );
    const chainAudios = Array.from(document.querySelectorAll('audio'));
    Object.defineProperty(chainAudios[0]!, 'paused', { value: true, configurable: true });
    fireEvent.click(screen.getAllByTestId('audio-waveform-play-btn')[0]!);
    fireEvent.click(screen.getByTestId('voice-memo-autoplay-toggle'));
    act(() => {
      Object.defineProperty(chainAudios[0]!, 'paused', { value: true, configurable: true });
      chainAudios[0]!.dispatchEvent(new Event('ended'));
    });

    expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument();
    expect(speakSpy).not.toHaveBeenCalled();
    expect(playCalls).toEqual(['/audio/first-chain.mp3']);

    rerenderChain(
      <>
        <AudioWaveformBubble
          src="/audio/first-chain.mp3"
          name="first-chain.mp3"
          voiceMemo
          sortOrder={1}
          lang="en"
        />
        <AudioWaveformBubble
          src="/audio/second-ready.mp3"
          name="second-pending.mp3"
          voiceMemo
          transcript="Second pending memo"
          sortOrder={2}
          lang="en"
        />
      </>,
    );
    await waitFor(() => expect(playCalls).toEqual(['/audio/first-chain.mp3', '/audio/second-ready.mp3']));
    expect(speakSpy).not.toHaveBeenCalled();
  });

  it('shows buffering spinner while network audio play() is pending, cancels on second click, and clears on resolve', async () => {
    let resolvePlay!: () => void;
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePlay = resolve;
        }),
    );

    render(
      <AudioWaveformBubble
        src="/audio/slow-network.mp3"
        name="slow-network.mp3"
        voiceMemo
        durationMs={6000}
        lang="en"
      />,
    );
    const audio = document.querySelector('audio')!;
    Object.defineProperty(audio, 'paused', { value: true, configurable: true });
    Object.defineProperty(audio, 'readyState', { value: 1, configurable: true });

    const playBtn = screen.getByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtn);
    await waitFor(() =>
      expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument(),
    );

    // Clicking while buffering cancels cleanly
    fireEvent.click(playBtn);
    expect(screen.queryByTestId('audio-waveform-loading-spinner')).not.toBeInTheDocument();
    expect(pauseSpy).toHaveBeenCalled();

    // Starting again and resolving play() clears the spinner
    fireEvent.click(playBtn);
    await waitFor(() =>
      expect(screen.getByTestId('audio-waveform-loading-spinner')).toBeInTheDocument(),
    );
    await act(async () => {
      resolvePlay();
    });
    expect(screen.queryByTestId('audio-waveform-loading-spinner')).not.toBeInTheDocument();
  });

  it('preserves audioStatus and audioError on user-attachment entries in extractEntryAttachments', () => {
    const topLevel = extractEntryAttachments({
      kind: 'user-attachment',
      fileName: 'memo.mp3',
      mimeType: 'audio/mpeg',
      audioStatus: 'synthesizing',
      audioError: 'retrying',
    });
    expect(topLevel[0]?.audioStatus).toBe('synthesizing');
    expect(topLevel[0]?.audioError).toBe('retrying');

    const nestedSnake = extractEntryAttachments({
      kind: 'user-attachment',
      attachments: [
        {
          fileName: 'memo-nested.mp3',
          mimeType: 'audio/mpeg',
          audio_status: 'FAILED',
          audio_error: 'HTTP 502',
        },
      ],
    });
    expect(nestedSnake[0]?.audioStatus).toBe('failed');
    expect(nestedSnake[0]?.audioError).toBe('HTTP 502');
  });

  it('auto-plays newly synthesized assistant voice memos when auto-play is enabled without interrupting active playback or honoring cancelled/user memos', async () => {
    const playCalls: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });

    // 1. autoAdvanceEnabled = false -> finishing synthesis does NOT auto-play
    const { rerender, unmount } = render(
      <AudioWaveformBubble
        src=""
        name="off-case.mp3"
        voiceMemo
        audioStatus="synthesizing"
        transcript="Auto play off"
        lang="zh"
      />,
    );
    rerender(
      <AudioWaveformBubble
        src="/audio/off-case.mp3"
        name="off-case.mp3"
        voiceMemo
        audioStatus="ready"
        transcript="Auto play off"
        durationMs={3000}
        lang="zh"
      />,
    );
    expect(playCalls).toEqual([]);
    unmount();

    // Enable auto-play
    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);

    // 2. Historical memo already ready on mount -> does NOT auto-play
    const { unmount: unmountHist } = render(
      <AudioWaveformBubble
        src="/audio/historical.mp3"
        name="historical.mp3"
        voiceMemo
        audioStatus="ready"
        transcript="Historical memo"
        durationMs={3000}
        lang="zh"
      />,
    );
    expect(playCalls).toEqual([]);
    unmountHist();

    // 3. Idle + auto-play enabled: synthesizing -> ready auto-plays automatically
    const { rerender: rerenderAuto, unmount: unmountAuto } = render(
      <AudioWaveformBubble
        src=""
        name="auto-1.mp3"
        voiceMemo
        audioStatus="synthesizing"
        transcript="Synthesized while auto-play on"
        lang="zh"
      />,
    );
    rerenderAuto(
      <AudioWaveformBubble
        src="/audio/auto-1.mp3"
        name="auto-1.mp3"
        voiceMemo
        audioStatus="ready"
        transcript="Synthesized while auto-play on"
        durationMs={4000}
        lang="zh"
      />,
    );
    await waitFor(() => expect(playCalls).toEqual(['/audio/auto-1.mp3']));
    unmountAuto();
    audioPlaybackCoordinator.stopAll();

    // 4. Another memo currently playing -> newly finished memo does NOT interrupt, plays after active ends
    playCalls.length = 0;
    const { rerender: rerenderBusy, unmount: unmountBusy } = render(
      <>
        <AudioWaveformBubble
          src="/audio/current.mp3"
          name="current.mp3"
          voiceMemo
          audioStatus="ready"
          sortOrder={1}
          lang="zh"
        />
        <AudioWaveformBubble
          src=""
          name="queued-synth.mp3"
          voiceMemo
          audioStatus="synthesizing"
          sortOrder={2}
          lang="zh"
        />
      </>,
    );
    const busyAudios = Array.from(document.querySelectorAll('audio'));
    Object.defineProperty(busyAudios[0]!, 'paused', { value: true, configurable: true });
    fireEvent.click(screen.getAllByTestId('audio-waveform-play-btn')[0]!);
    expect(playCalls).toEqual(['/audio/current.mp3']);

    rerenderBusy(
      <>
        <AudioWaveformBubble
          src="/audio/current.mp3"
          name="current.mp3"
          voiceMemo
          audioStatus="ready"
          sortOrder={1}
          lang="zh"
        />
        <AudioWaveformBubble
          src="/audio/queued-synth.mp3"
          name="queued-synth.mp3"
          voiceMemo
          audioStatus="ready"
          sortOrder={2}
          lang="zh"
        />
      </>,
    );
    expect(playCalls).toEqual(['/audio/current.mp3']);

    act(() => {
      Object.defineProperty(busyAudios[0]!, 'paused', { value: true, configurable: true });
      busyAudios[0]!.dispatchEvent(new Event('ended'));
    });
    await waitFor(() => expect(playCalls).toEqual(['/audio/current.mp3', '/audio/queued-synth.mp3']));
    unmountBusy();
    audioPlaybackCoordinator.stopAll();

    // 5. Two synthesizing memos finish in the same commit -> only first claims immediately, second plays on ended
    playCalls.length = 0;
    const { rerender: rerenderDual, unmount: unmountDual } = render(
      <>
        <AudioWaveformBubble
          src=""
          name="dual-1.mp3"
          voiceMemo
          audioStatus="synthesizing"
          sortOrder={1}
          lang="zh"
        />
        <AudioWaveformBubble
          src=""
          name="dual-2.mp3"
          voiceMemo
          audioStatus="synthesizing"
          sortOrder={2}
          lang="zh"
        />
      </>,
    );
    rerenderDual(
      <>
        <AudioWaveformBubble
          src="/audio/dual-1.mp3"
          name="dual-1.mp3"
          voiceMemo
          audioStatus="ready"
          sortOrder={1}
          lang="zh"
        />
        <AudioWaveformBubble
          src="/audio/dual-2.mp3"
          name="dual-2.mp3"
          voiceMemo
          audioStatus="ready"
          sortOrder={2}
          lang="zh"
        />
      </>,
    );
    await waitFor(() => expect(playCalls).toEqual(['/audio/dual-1.mp3']));
    const dualAudios = Array.from(document.querySelectorAll('audio'));
    act(() => {
      Object.defineProperty(dualAudios[0]!, 'paused', { value: true, configurable: true });
      dualAudios[0]!.dispatchEvent(new Event('ended'));
    });
    await waitFor(() => expect(playCalls).toEqual(['/audio/dual-1.mp3', '/audio/dual-2.mp3']));
    unmountDual();
    audioPlaybackCoordinator.stopAll();

    // 6. Explicit user cancel suppresses auto-play when synthesis finishes
    playCalls.length = 0;
    const { rerender: rerenderCancel, unmount: unmountCancel } = render(
      <AudioWaveformBubble
        src=""
        name="cancelled.mp3"
        voiceMemo
        audioStatus="synthesizing"
        lang="zh"
      />,
    );
    const cancelPlayBtn = screen.getByTestId('audio-waveform-play-btn');
    fireEvent.click(cancelPlayBtn); // wait
    fireEvent.click(cancelPlayBtn); // cancel explicitly
    rerenderCancel(
      <AudioWaveformBubble
        src="/audio/cancelled.mp3"
        name="cancelled.mp3"
        voiceMemo
        audioStatus="ready"
        lang="zh"
      />,
    );
    expect(playCalls).toEqual([]);
    unmountCancel();

    // 7. User's own voice memo (isUser=true) transitioning pending -> ready does NOT auto-play
    playCalls.length = 0;
    const { rerender: rerenderUser } = render(
      <AudioWaveformBubble
        src=""
        name="user-memo.mp3"
        isUser
        voiceMemo
        audioStatus="synthesizing"
        lang="zh"
      />,
    );
    rerenderUser(
      <AudioWaveformBubble
        src="/audio/user-memo.mp3"
        name="user-memo.mp3"
        isUser
        voiceMemo
        audioStatus="ready"
        lang="zh"
      />,
    );
    expect(playCalls).toEqual([]);
  });

  it('keeps audio playing when scrolled off-screen (unmounted) and restores state on remount', () => {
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

    const { unmount } = render(
      <AudioWaveformBubble
        playbackId="bot-1:e-scroll:0"
        agentId="bot-1"
        src="/audio/long-memo.mp3"
        name="long-memo.mp3"
        voiceMemo
        durationMs={12_000}
        lang="en"
      />,
    );

    const audio = document.querySelector('audio')!;
    Object.defineProperty(audio, 'paused', { value: true, configurable: true });
    Object.defineProperty(audio, 'duration', { value: 12, configurable: true });
    fireEvent.loadedMetadata(audio);

    fireEvent.click(screen.getByTestId('audio-waveform-speed-btn'));
    expect(screen.getByTestId('audio-waveform-speed-btn')).toHaveTextContent('1.5×');
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-1:e-scroll:0');

    // Simulate Virtuoso unmounting the row while scrolling up
    unmount();
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(document.querySelector('audio')).toBe(audio);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-1:e-scroll:0');

    // Audio continues advancing while unmounted
    Object.defineProperty(audio, 'currentTime', { value: 5, configurable: true });
    act(() => {
      audio.dispatchEvent(new Event('timeupdate'));
    });

    // Remounting when user scrolls back down restores Pause button, countdown (7s remaining), and 1.5x speed
    render(
      <AudioWaveformBubble
        playbackId="bot-1:e-scroll:0"
        agentId="bot-1"
        src="/audio/long-memo.mp3"
        name="long-memo.mp3"
        voiceMemo
        durationMs={12_000}
        lang="en"
      />,
    );
    expect(screen.getByTestId('audio-waveform-play-btn')).toHaveAttribute('aria-label', 'Pause');
    expect(screen.getByTestId('audio-waveform-timer')).toHaveTextContent('0:07');
    expect(screen.getByTestId('audio-waveform-speed-btn')).toHaveTextContent('1.5×');

    // Clicking Pause pauses the persistent audio element
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
  });

  it('pauses and cleans up an off-screen playing memo when another bubble starts playing', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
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

    const first = render(
      <AudioWaveformBubble
        playbackId="bot-1:m1:0"
        agentId="bot-1"
        src="/audio/m1.mp3"
        name="m1.mp3"
        voiceMemo
        lang="en"
      />,
    );
    const audio1 = document.querySelector('audio')!;
    Object.defineProperty(audio1, 'paused', { value: true, configurable: true });
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    first.unmount();

    // Render and start second memo while first is off-screen
    render(
      <AudioWaveformBubble
        playbackId="bot-1:m2:0"
        agentId="bot-1"
        src="/audio/m2.mp3"
        name="m2.mp3"
        voiceMemo
        lang="en"
      />,
    );
    const audio2 = document.querySelector('audio[src="/audio/m2.mp3"]')!;
    Object.defineProperty(audio2, 'paused', { value: true, configurable: true });
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));

    expect(pauseSpy).toHaveBeenCalled();
    expect(document.querySelector('audio[src="/audio/m1.mp3"]')).toBeNull();
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-1:m2:0');
  });

  it('auto-advances through playlist and starts waiting-for-synthesis memos while both are off-screen', async () => {
    const playCalls: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });

    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
    audioPlaybackCoordinator.updatePlaylist('bot-1', [
      { id: 'bot-1:p1:0', agentId: 'bot-1', src: '/audio/p1.mp3', sortOrder: 100 },
      { id: 'bot-1:p2:0', agentId: 'bot-1', src: '/audio/p2.mp3', sortOrder: 200 },
    ]);

    const { unmount } = render(
      <AudioWaveformBubble
        playbackId="bot-1:p1:0"
        agentId="bot-1"
        src="/audio/p1.mp3"
        name="p1.mp3"
        voiceMemo
        sortOrder={100}
        lang="en"
      />,
    );
    const audio1 = document.querySelector('audio[src="/audio/p1.mp3"]')!;
    Object.defineProperty(audio1, 'paused', { value: true, configurable: true });
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    unmount();

    // p1 finishes while both p1 and p2 are unmounted -> p2 starts directly in audio host
    act(() => {
      Object.defineProperty(audio1, 'paused', { value: true, configurable: true });
      audio1.dispatchEvent(new Event('ended'));
    });

    expect(playCalls).toEqual(['/audio/p1.mp3', '/audio/p2.mp3']);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-1:p2:0');
    audioPlaybackCoordinator.stopAll();

    // Waiting-for-synthesis memo unmounted before src arrives -> starts when playlist delivers finalized src
    playCalls.length = 0;
    audioPlaybackCoordinator.updatePlaylist('bot-1', [
      { id: 'bot-1:w1:0', agentId: 'bot-1', src: '', audioStatus: 'synthesizing', sortOrder: 300 },
    ]);
    const waiting = render(
      <AudioWaveformBubble
        playbackId="bot-1:w1:0"
        agentId="bot-1"
        src=""
        audioStatus="synthesizing"
        name="w1.mp3"
        voiceMemo
        sortOrder={300}
        lang="en"
      />,
    );
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    waiting.unmount();
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-1:w1:0');

    act(() => {
      audioPlaybackCoordinator.updatePlaylist('bot-1', [
        { id: 'bot-1:w1:0', agentId: 'bot-1', src: '/audio/w1-ready.mp3', audioStatus: 'ready', sortOrder: 300 },
      ]);
    });

    await waitFor(() => expect(playCalls).toEqual(['/audio/w1-ready.mp3']));
  });
});
