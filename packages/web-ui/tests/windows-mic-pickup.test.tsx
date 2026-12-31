import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import {
  DEFAULT_MIC_PREFERENCES,
  acquireMicStream,
  buildMicAudioConstraints,
  writeMicPreferences,
} from '@/lib/mic-capture';
import {
  SoftwareMicAgc,
  computePcmRms,
  mixInputChannelsToMono,
  pcm16Base64ToFloat32,
} from '@/lib/voice-audio';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
  };
}

function makeSine(length: number, amplitude: number, freq = 440, sampleRate = 24000): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude;
  }
  return out;
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({
    initialized: true,
    authenticated: true,
    hostId: 'host-mic-test',
    lang: 'zh',
    appearance: 'light',
    hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
  });
  useUiStore.setState({
    voiceCallAgentId: null,
    toasts: [],
  });
  useChatStore.setState({
    entriesByAgent: {},
    draftByAgent: {},
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SoftwareMicAgc', () => {
  it('boosts quiet Windows speech above VAD thresholds while keeping silence low', () => {
    const agc = new SoftwareMicAgc({ enabled: true, manualGain: 1.0, targetRms: 0.1, maxGain: 8.0 });

    // Seed ambient noise floor (~0.0008 RMS)
    const noise = makeSine(480, 0.0008 * Math.SQRT2, 120);
    for (let i = 0; i < 10; i += 1) {
      agc.process(noise);
    }
    const boostedNoise = agc.process(noise);
    expect(computePcmRms(boostedNoise)).toBeLessThan(0.0065);

    // Quiet speech (~0.006 RMS) ramps up cleanly above 0.03 RMS within a few frames
    const quietSpeech = makeSine(480, 0.006 * Math.SQRT2, 440);
    let lastOut = quietSpeech;
    for (let i = 0; i < 6; i += 1) {
      lastOut = agc.process(quietSpeech);
    }
    expect(computePcmRms(lastOut)).toBeGreaterThan(0.03);
  });

  it('leaves loud speech untouched at 1.0x and clamps extreme peaks without hard clipping', () => {
    const agc = new SoftwareMicAgc({ enabled: true, manualGain: 1.0 });
    const loud = makeSine(480, 0.35);
    const out = agc.process(loud);
    expect(agc.currentGain).toBeCloseTo(1.0, 2);
    expect(out).toBe(loud);

    // Extreme peak with manual gain 4.0 never clips past 1.0
    agc.updateConfig({ manualGain: 4.0 });
    const hot = makeSine(480, 0.6);
    const limited = agc.process(hot);
    let maxAbs = 0;
    for (let i = 0; i < limited.length; i += 1) {
      maxAbs = Math.max(maxAbs, Math.abs(limited[i] ?? 0));
    }
    expect(maxAbs).toBeLessThanOrEqual(0.995);
  });

  it('freezes upward gain adaptation while agent is speaking', () => {
    const agc = new SoftwareMicAgc({ enabled: true, manualGain: 1.0, targetRms: 0.1, maxGain: 8.0 });
    const quietEcho = makeSine(480, 0.008 * Math.SQRT2);
    const gainBefore = agc.currentGain;
    for (let i = 0; i < 8; i += 1) {
      agc.process(quietEcho, { freezeAdaptation: true });
    }
    expect(agc.currentGain).toBeCloseTo(gainBefore, 4);
  });
});

describe('mixInputChannelsToMono', () => {
  it('passes through mono, averages balanced stereo, recovers ch1-only USB mic, and avoids inverted-phase cancellation', () => {
    const sig = makeSine(256, 0.2);
    const mono = mixInputChannelsToMono([sig]);
    expect(mono.length).toBe(256);
    expect(mono[10]).toBeCloseTo(sig[10]!, 6);

    const balanced = mixInputChannelsToMono([sig, sig]);
    expect(computePcmRms(balanced)).toBeCloseTo(computePcmRms(sig), 4);

    // 2-ch USB interface where mic is only on channel 1
    const silent = new Float32Array(256);
    const ch1Only = mixInputChannelsToMono([silent, sig]);
    expect(computePcmRms(ch1Only)).toBeCloseTo(computePcmRms(sig), 4);

    // Inverted-phase dual-mic array must NOT cancel to zero
    const inverted = new Float32Array(sig.length);
    for (let i = 0; i < sig.length; i += 1) inverted[i] = -sig[i]!;
    const dualInverted = mixInputChannelsToMono([sig, inverted]);
    expect(computePcmRms(dualInverted)).toBeCloseTo(computePcmRms(sig), 4);
  });
});

describe('mic-capture constraints & fallback', () => {
  it('builds optimal constraints for dictation vs voice-call', () => {
    const dictation = buildMicAudioConstraints('dictation', {
      ...DEFAULT_MIC_PREFERENCES,
      deviceId: 'usb-mic-1',
    });
    expect(dictation).toMatchObject({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
      channelCount: { ideal: 1 },
      deviceId: { exact: 'usb-mic-1' },
    });

    const callNoAec = buildMicAudioConstraints('voice-call', {
      ...DEFAULT_MIC_PREFERENCES,
      callEchoCancellation: false,
    });
    expect(callNoAec).toMatchObject({
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    });
  });

  it('falls back from unplugged deviceId -> default constraints -> { audio: true }, and rethrows permission denied', async () => {
    const orig = navigator.mediaDevices;
    const fakeStream = { getTracks: () => [] } as unknown as MediaStream;

    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { name: 'NotFoundError' }))
      .mockResolvedValueOnce(fakeStream);
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });

    try {
      const stream = await acquireMicStream('dictation', {
        ...DEFAULT_MIC_PREFERENCES,
        deviceId: 'missing-device',
      });
      expect(stream).toBe(fakeStream);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect((getUserMedia.mock.calls[1]![0] as MediaStreamConstraints).audio).not.toHaveProperty(
        'deviceId',
      );

      getUserMedia.mockReset();
      getUserMedia.mockRejectedValueOnce(
        Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
      );
      await expect(
        acquireMicStream('dictation', { ...DEFAULT_MIC_PREFERENCES, deviceId: 'missing-device' }),
      ).rejects.toMatchObject({ name: 'NotAllowedError' });
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', { value: orig, configurable: true });
    }
  });
});

describe('VoiceCallOverlay & Composer Windows mic pickup integration', () => {
  it('boosts quiet 0.007 speech to trigger onset + commit in VoiceCallOverlay and sends sensitivity thresholds', async () => {
    const bot = makeAgent('bot-win-mic', 'WinMicBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-win-mic' });
    useUiStore.setState({ voiceCallAgentId: 'bot-win-mic' });
    writeMicPreferences({ sensitivity: 'auto', autoBoost: true, inputGain: 1.0 });

    const sentFrames: Array<Record<string, unknown>> = [];
    const origWs = globalThis.WebSocket;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {}
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [],
      defaults: { voiceId: '', speed: 1.0 },
    });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });

    const origMediaDevices = navigator.mediaDevices;
    const origAudioCtx = window.AudioContext;

    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn(), enabled: true }],
          getAudioTracks: () => [{ stop: vi.fn(), enabled: true }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'audioinput', deviceId: 'mic-1', label: 'USB Desk Mic', groupId: 'g1' },
        ]),
      },
      configurable: true,
    });

    let capturedProcessor: { onaudioprocess: ((ev: unknown) => void) | null } | null = null;
    class FakeAudioContext {
      sampleRate = 48000;
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
      }));
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() }));
      createOscillator = vi.fn(() => ({
        type: 'sine',
        frequency: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }));
      createScriptProcessor = vi.fn(() => {
        capturedProcessor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() } as unknown as {
          onaudioprocess: ((ev: unknown) => void) | null;
        };
        return capturedProcessor;
      });
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

    try {
      render(<VoiceCallOverlay />);
      await waitFor(() => expect(capturedProcessor?.onaudioprocess).toBeTypeOf('function'));

      // Initial session.update must include auto sensitivity host thresholds
      const sessionUpdate = sentFrames.find((f) => f.type === 'session.update') as
        | { session?: { turn_detection?: { threshold?: number; silence_threshold?: number } } }
        | undefined;
      expect(sessionUpdate?.session?.turn_detection?.threshold).toBe(0.012);
      expect(sessionUpdate?.session?.turn_detection?.silence_threshold).toBe(0.008);

      // Quiet Windows speech (0.007 amplitude -> ~0.005 RMS) must be boosted and auto-commit
      const quietSpeech = makeSine(2048, 0.007, 440, 48000);
      const nowSpy = vi.spyOn(Date, 'now');
      for (let i = 0; i < 6; i += 1) {
        nowSpy.mockReturnValue(20_000 + i * 40);
        act(() => {
          capturedProcessor!.onaudioprocess!({
            inputBuffer: { numberOfChannels: 1, getChannelData: () => quietSpeech },
          });
        });
      }

      const appended = sentFrames.filter(
        (f) => f.type === 'input_audio_buffer.append' && typeof f.audio === 'string',
      );
      expect(appended.length).toBeGreaterThan(0);
      const lastSamples = pcm16Base64ToFloat32(String(appended[appended.length - 1]!.audio));
      expect(computePcmRms(lastSamples)).toBeGreaterThan(0.018);

      const silence = new Float32Array(2048);
      nowSpy.mockReturnValue(22_000);
      act(() => {
        capturedProcessor!.onaudioprocess!({
          inputBuffer: { numberOfChannels: 1, getChannelData: () => silence },
        });
      });
      expect(sentFrames.some((f) => f.type === 'input_audio_buffer.commit')).toBe(true);

      // Settings drawer renders mic device selector and sensitivity controls
      await userEvent.click(screen.getByTestId('voice-call-settings-btn'));
      expect(await screen.findByTestId('voice-call-mic-select')).toBeInTheDocument();
      expect(screen.getByTestId('voice-mic-sensitivity-high')).toBeInTheDocument();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      Object.defineProperty(navigator, 'mediaDevices', { value: origMediaDevices, configurable: true });
      (window as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('Composer dictation disables echoCancellation/noiseSuppression and stops boosted + raw tracks on cancel', async () => {
    const bot = makeAgent('bot-dict', 'DictBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-dict' });

    const rawStop = vi.fn();
    const boostedStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const getUserMediaSpy = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: rawStop }],
      getAudioTracks: () => [{ stop: rawStop }],
    });

    const origMedia = navigator.mediaDevices;
    const origRec = globalThis.MediaRecorder;
    const origAudioCtx = window.AudioContext;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      resume = vi.fn().mockResolvedValue(undefined);
      close = ctxClose;
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createBiquadFilter = vi.fn(() => ({
        type: 'highpass',
        frequency: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createAnalyser = vi.fn(() => ({
        fftSize: 64,
        frequencyBinCount: 32,
        connect: vi.fn(),
        disconnect: vi.fn(),
        getByteFrequencyData: vi.fn(),
        getFloatTimeDomainData: vi.fn((arr: Float32Array) => arr.fill(0.01)),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 1, setTargetAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createDynamicsCompressor = vi.fn(() => ({
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 0 },
        attack: { value: 0 },
        release: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createMediaStreamDestination = vi.fn(() => ({
        stream: { getTracks: () => [{ stop: boostedStop }] },
        disconnect: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

    let recordedStream: MediaStream | null = null;
    class FakeRecorder {
      static isTypeSupported = vi.fn(() => true);
      state = 'inactive';
      mimeType = 'audio/webm;codecs=opus';
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor(stream: MediaStream) {
        recordedStream = stream;
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    }
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeRecorder;

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-dict',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    try {
      render(<Composer agent={bot} />);
      await userEvent.click(screen.getByTestId('composer-mic-btn'));

      await waitFor(() => expect(getUserMediaSpy).toHaveBeenCalledTimes(1));
      const constraints = getUserMediaSpy.mock.calls[0]![0] as MediaStreamConstraints;
      expect(constraints.audio).toMatchObject({
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
        channelCount: { ideal: 1 },
      });
      expect(recordedStream).not.toBeNull();

      await userEvent.click(screen.getByTestId('composer-dictation-cancel'));
      await waitFor(() => expect(rawStop).toHaveBeenCalled());
      expect(boostedStop).toHaveBeenCalled();
      expect(ctxClose).toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMedia });
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = origRec;
      (window as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('Composer stops active dictation (recorder, raw/boosted tracks, AudioContext, RAF) on unmount', async () => {
    const bot = makeAgent('bot-unmount-dict', 'UnmountDictBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-unmount-dict' });

    const rawStop = vi.fn();
    const boostedStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const getUserMediaSpy = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: rawStop }],
      getAudioTracks: () => [{ stop: rawStop }],
    });

    const origMedia = navigator.mediaDevices;
    const origRec = globalThis.MediaRecorder;
    const origAudioCtx = window.AudioContext;
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame');

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      resume = vi.fn().mockResolvedValue(undefined);
      close = ctxClose;
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createBiquadFilter = vi.fn(() => ({
        type: 'highpass',
        frequency: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createAnalyser = vi.fn(() => ({
        fftSize: 64,
        frequencyBinCount: 32,
        connect: vi.fn(),
        disconnect: vi.fn(),
        getByteFrequencyData: vi.fn(),
        getFloatTimeDomainData: vi.fn((arr: Float32Array) => arr.fill(0.01)),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 1, setTargetAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createDynamicsCompressor = vi.fn(() => ({
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 0 },
        attack: { value: 0 },
        release: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createMediaStreamDestination = vi.fn(() => ({
        stream: { getTracks: () => [{ stop: boostedStop }] },
        disconnect: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

    const recorderStopSpy = vi.fn();
    class FakeRecorder {
      static isTypeSupported = vi.fn(() => true);
      state = 'inactive';
      mimeType = 'audio/webm;codecs=opus';
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        recorderStopSpy();
        this.state = 'inactive';
        // Intentionally do NOT invoke onstop synchronously to ensure unmount cleans up directly
      }
    }
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeRecorder;

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-unmount-dict',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    try {
      const { unmount } = render(<Composer agent={bot} />);
      await userEvent.click(screen.getByTestId('composer-mic-btn'));
      await waitFor(() => expect(screen.getByTestId('composer-dictation-bar')).toBeInTheDocument());

      unmount();

      expect(recorderStopSpy).toHaveBeenCalledTimes(1);
      expect(rawStop).toHaveBeenCalledTimes(1);
      expect(boostedStop).toHaveBeenCalledTimes(1);
      expect(ctxClose).toHaveBeenCalledTimes(1);
      expect(cancelRafSpy).toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMedia });
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = origRec;
      (window as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('Composer revokes created image/video object URLs on remove, send, and unmount', async () => {
    const bot = makeAgent('bot-blob', 'BlobBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-blob' });
    useChatStore.setState({ draftByAgent: {}, entriesByAgent: {}, optimisticByAgent: {} });

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    const createSpy = vi.fn(() => `blob:test-url-${++urlSeq}`);
    const revokeSpy = vi.fn();
    URL.createObjectURL = createSpy;
    URL.revokeObjectURL = revokeSpy;

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-blob',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'uploadAttachmentChunk').mockResolvedValue({
      committedPath: '/tmp/uploaded.png',
    } as never);
    vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true } as never);

    try {
      const { unmount } = render(<Composer agent={bot} />);
      const imgFile1 = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
      const vidFile = new File([new Uint8Array([4, 5, 6])], 'clip.mp4', { type: 'video/mp4' });

      const fileInput = document.querySelector('input[type="file"][accept*="image/*"]') as HTMLInputElement;
      expect(fileInput).toBeTruthy();

      await act(async () => {
        Object.defineProperty(fileInput, 'files', { value: [imgFile1, vidFile], configurable: true });
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      });

      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));

      // Remove the first (image) attachment -> revokes blob:test-url-1
      const removeBtns = await screen.findAllByLabelText('Remove attachment');
      await userEvent.click(removeBtns[0]!);
      await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('blob:test-url-1'));

      // Send message with remaining video attachment -> revokes blob:test-url-2
      await userEvent.click(screen.getByTestId('composer-send-btn'));
      await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('blob:test-url-2'));

      // Attach another image and unmount without sending -> revokes blob:test-url-3
      const imgFile2 = new File([new Uint8Array([7, 8])], 'b.png', { type: 'image/png' });
      await act(async () => {
        Object.defineProperty(fileInput, 'files', { value: [imgFile2], configurable: true });
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(3));

      unmount();
      expect(revokeSpy).toHaveBeenCalledWith('blob:test-url-3');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
