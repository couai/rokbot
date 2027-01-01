import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { BoxScreensaver, CloudComputerModal } from '@/components/computer/CloudComputerModal';
import { readLocalPointerMode } from '@/components/computer/vnc-helpers';
import {
  ClientSilenceVad,
  DEFAULT_VAD_SILENCE_MS,
  VOICE_VAD_PACING_OPTIONS,
  computePcmRms,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
  resampleFloat32To24kHz,
  resolveVoiceVadPacing,
} from '@/lib/voice-audio';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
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
    ...patch,
  };
}

describe('Phase C Parity (Domain 6: Voice Call & Cloud Computer Box)', () => {
  beforeEach(() => {
    localStorage.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-phase-c',
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useUiStore.setState({
      rightPanelOpen: false,
      rightPanelTab: 'detail',
      mobileView: 'chat',
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      voiceCallElapsedSec: 0,
      voiceCallMinimized: false,
      voiceCallFeedback: null,
      computerModal: null,
      foreverBoxRevisionByAgent: {},
      toasts: [],
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
      optimisticByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resamples PCM16@24kHz cleanly and runs ClientSilenceVad onset + 900ms silence commit without double-firing', () => {
    // 48kHz -> 24kHz halves length
    const input48k = new Float32Array(960);
    for (let i = 0; i < input48k.length; i += 1) {
      input48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }
    const resampled = resampleFloat32To24kHz(input48k, 48000);
    expect(resampled.length).toBe(480);

    // Round-trip float32 -> base64 PCM16 -> float32
    const b64 = float32ToPcm16Base64(resampled);
    const decoded = pcm16Base64ToFloat32(b64);
    expect(decoded.length).toBe(480);
    expect(computePcmRms(decoded)).toBeCloseTo(computePcmRms(resampled), 2);

    // Client-side VAD onset & silence commit
    const onSpeechStart = vi.fn();
    const onSilenceCommit = vi.fn();
    const vad = new ClientSilenceVad({
      speechThreshold: 0.02,
      silenceThreshold: 0.012,
      onsetMs: 80,
      silenceMs: 900,
      onSpeechStart,
      onSilenceCommit,
    });

    vad.processFrame(0.005, 100);
    expect(onSpeechStart).not.toHaveBeenCalled();

    vad.processFrame(0.08, 200);
    expect(onSpeechStart).not.toHaveBeenCalled(); // awaiting 80ms onset window

    vad.processFrame(0.08, 290);
    expect(onSpeechStart).toHaveBeenCalledTimes(1);
    expect(vad.speaking).toBe(true);

    // Quiet for 500ms -> not committed yet
    vad.processFrame(0.004, 790);
    expect(onSilenceCommit).not.toHaveBeenCalled();

    // Quiet for >= 900ms -> commits once
    vad.processFrame(0.004, 1200);
    expect(onSilenceCommit).toHaveBeenCalledTimes(1);
    expect(vad.speaking).toBe(false);

      // Continued silence does NOT double-commit
      vad.processFrame(0.002, 2500);
      expect(onSilenceCommit).toHaveBeenCalledTimes(1);
    });

  it('defaults ClientSilenceVad silence to 1500ms, supports pacing presets, hot updateConfig, hysteresis tail, and manual no-auto-commit', () => {
    expect(DEFAULT_VAD_SILENCE_MS).toBe(1500);
    expect(VOICE_VAD_PACING_OPTIONS.map((o) => [o.id, o.silenceMs])).toEqual([
      ['fast', 900],
      ['normal', 1500],
      ['long', 2400],
      ['manual', null],
    ]);
    expect(resolveVoiceVadPacing(undefined)).toBe('normal');
    expect(resolveVoiceVadPacing('bogus')).toBe('normal');
    expect(resolveVoiceVadPacing('manual')).toBe('manual');

    const onSpeechStart = vi.fn();
    const onSilenceCommit = vi.fn();
    const vad = new ClientSilenceVad({ onsetMs: 80, onSpeechStart, onSilenceCommit });
    expect(vad.silenceMs).toBe(1500);
    expect(vad.enabled).toBe(true);

    // Onset at t=200
    vad.processFrame(0.08, 100);
    vad.processFrame(0.08, 200);
    expect(onSpeechStart).toHaveBeenCalledTimes(1);

    // Hysteresis band (0.018 between silence 0.014 and speech 0.022) keeps turn alive
    vad.processFrame(0.018, 1400);
    // Real silence starts at t=1400; 1490ms later still pending, 1510ms later commits
    vad.processFrame(0.001, 2890);
    expect(onSilenceCommit).not.toHaveBeenCalled();
    vad.processFrame(0.001, 2910);
    expect(onSilenceCommit).toHaveBeenCalledTimes(1);

    // Manual mode (enabled: false) detects onset but never auto-commits
    onSilenceCommit.mockClear();
    vad.updateConfig({ enabled: false });
    vad.processFrame(0.08, 4000);
    vad.processFrame(0.08, 4100);
    expect(onSpeechStart).toHaveBeenCalledTimes(2);
    vad.processFrame(0.001, 4200);
    vad.processFrame(0.001, 12000);
    expect(onSilenceCommit).not.toHaveBeenCalled();

    // Re-enable with fast 900ms pacing: pending silence timer restarts from next frame
    vad.updateConfig({ enabled: true, silenceMs: 900 });
    expect(vad.silenceMs).toBe(900);
    vad.processFrame(0.001, 12100);
    vad.processFrame(0.001, 12900);
    expect(onSilenceCommit).not.toHaveBeenCalled();
    vad.processFrame(0.001, 13050);
    expect(onSilenceCommit).toHaveBeenCalledTimes(1);

    // Long 2400ms pacing hot update
    onSilenceCommit.mockClear();
    vad.updateConfig({ silenceMs: 2400 });
    vad.processFrame(0.08, 14000);
    vad.processFrame(0.08, 14100);
    vad.processFrame(0.001, 15000);
    vad.processFrame(0.001, 16400);
    expect(onSilenceCommit).not.toHaveBeenCalled();
    vad.processFrame(0.001, 16550);
    expect(onSilenceCommit).toHaveBeenCalledTimes(1);
  });

  it('captures PCM16@24kHz via AudioWorkletNode inline Blob URL when available and deduplicates optimistic receipt against server receipt', async () => {
    const bot = makeAgent('bot-aw', 'WorkletBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-aw' });
    useUiStore.setState({ voiceCallAgentId: 'bot-aw' });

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
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-aw',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });

    const origMediaDevices = navigator.mediaDevices;
    const origAudioCtx = window.AudioContext;
    const origWorkletNode = (globalThis as unknown as { AudioWorkletNode?: unknown }).AudioWorkletNode;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;

    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn(), enabled: true }],
          getAudioTracks: () => [{ stop: vi.fn(), enabled: true }],
        }),
      },
      configurable: true,
    });

    const addModuleSpy = vi.fn().mockResolvedValue(undefined);
    let workletPort: { onmessage: ((ev: MessageEvent) => void) | null } | null = null;

    class FakeAudioWorkletNode {
      port = { onmessage: null as ((ev: MessageEvent) => void) | null };
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        workletPort = this.port;
      }
    }
    (globalThis as unknown as { AudioWorkletNode: unknown }).AudioWorkletNode = FakeAudioWorkletNode;
    URL.createObjectURL = vi.fn(() => 'blob:rokbot-worklet');
    URL.revokeObjectURL = vi.fn();

    class FakeAudioCtx {
      sampleRate = 48000;
      state = 'running';
      currentTime = 0;
      destination = {};
      audioWorklet = { addModule: addModuleSpy };
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createAnalyser = vi.fn(() => ({ fftSize: 256, frequencyBinCount: 128, connect: vi.fn() }));
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() }));
      createOscillator = vi.fn(() => ({
        type: 'sine',
        frequency: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioCtx;

    try {
      render(<VoiceCallOverlay />);
      await waitFor(() => expect(addModuleSpy).toHaveBeenCalledWith('blob:rokbot-worklet'));
      await waitFor(() => expect(workletPort?.onmessage).toBeTypeOf('function'));

      const samples = new Float32Array(1024).fill(0.15);
      act(() => {
        workletPort!.onmessage!({ data: samples } as MessageEvent);
      });
      expect(sentFrames.some((f) => f.type === 'input_audio_buffer.append' && typeof f.audio === 'string')).toBe(true);

      // Optimistic voice receipt is deduplicated once server receipt arrives with same callId
      useChatStore.getState().upsertOptimisticVoiceReceipt('bot-aw', {
        callId: 'c-dedup',
        startedAtMs: 1000,
        endedAtMs: 5000,
        durationMs: 4000,
        turns: [],
      });
      expect(useChatStore.getState().entriesByAgent['bot-aw']).toHaveLength(1);
      useChatStore.getState().applyTranscriptSnapshot('bot-aw', [
        ...(useChatStore.getState().entriesByAgent['bot-aw'] ?? []),
        {
          id: 'vcall-rcpt-server',
          kind: 'voice-call',
          callId: 'c-dedup',
          startedAtMs: 1000,
          endedAtMs: 5000,
          durationMs: 4000,
          turns: [],
          timestampMs: 5000,
        } as unknown as import('@rokbot/protocol').TolerantTranscriptEntry,
      ]);
      // applyTranscriptSnapshot replaces directly; verify queueStreamingEntry upsert also deduplicates
      useChatStore.getState().applyTranscriptSnapshot('bot-aw', []);
      useChatStore.getState().upsertOptimisticVoiceReceipt('bot-aw', {
        callId: 'c-dedup-2',
        startedAtMs: 1000,
        endedAtMs: 5000,
        durationMs: 4000,
        turns: [],
      });
      useChatStore.getState().queueStreamingEntry('bot-aw', 'appended', {
        id: 'vcall-rcpt-server-2',
        kind: 'voice-call',
        callId: 'c-dedup-2',
        startedAtMs: 1000,
        endedAtMs: 5000,
        durationMs: 4000,
        turns: [],
        timestampMs: 5000,
      } as unknown as import('@rokbot/protocol').TolerantTranscriptEntry);
      await waitFor(() => {
        const list = useChatStore.getState().entriesByAgent['bot-aw'] ?? [];
        expect(list.filter((e) => (e as { callId?: string }).callId === 'c-dedup-2')).toHaveLength(1);
        expect(list[0]?.id).toBe('vcall-rcpt-server-2');
      });
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      Object.defineProperty(navigator, 'mediaDevices', { value: origMediaDevices, configurable: true });
      (window as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
      (globalThis as unknown as { AudioWorkletNode?: unknown }).AudioWorkletNode = origWorkletNode;
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('streams real mic PCM16@24kHz via ScriptProcessor fallback, auto-commits on VAD silence, and renders Mic-Permission-Denied Retry banner', async () => {
    const bot = makeAgent('bot-mic', 'MicBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-mic' });
    useUiStore.setState({ voiceCallAgentId: 'bot-mic' });

    const sentFrames: Array<Record<string, unknown>> = [];
    const origWs = globalThis.WebSocket;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-mic',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });

    const origMediaDevices = navigator.mediaDevices;
    const origAudioCtx = window.AudioContext;

    const getUserMediaSpy = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }))
      .mockResolvedValue({
        getTracks: () => [{ stop: vi.fn(), enabled: true }],
        getAudioTracks: () => [{ stop: vi.fn(), enabled: true }],
      });

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: getUserMediaSpy },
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
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(140)),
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

      // Denied first -> shows Mic-Permission-Denied banner + Retry button
      const banner = await screen.findByTestId('voice-mic-permission-banner');
      expect(banner).toHaveTextContent('麦克风权限被拒绝');

      // Click Retry -> succeeds and sets up ScriptProcessorNode PCM capture
      await userEvent.click(screen.getByTestId('voice-mic-retry-btn'));
      await waitFor(() => expect(capturedProcessor?.onaudioprocess).toBeTypeOf('function'));
      expect(screen.queryByTestId('voice-mic-permission-banner')).not.toBeInTheDocument();

      // Feed loud 48kHz speech buffer (>= 960 samples -> >= 480 samples @ 24kHz)
      const loud = new Float32Array(1024);
      loud.fill(0.25);
      const nowSpy = vi.spyOn(Date, 'now');
      nowSpy.mockReturnValue(10_000);
      act(() => {
        capturedProcessor!.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
      });
      nowSpy.mockReturnValue(10_120);
      act(() => {
        capturedProcessor!.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
      });

      expect(sentFrames.some((f) => f.type === 'input_audio_buffer.append' && typeof f.audio === 'string')).toBe(true);

      // Feed silence past 1500ms -> client VAD auto-sends input_audio_buffer.commit
      const quiet = new Float32Array(1024);
      nowSpy.mockReturnValue(11_750);
      act(() => {
        capturedProcessor!.onaudioprocess!({ inputBuffer: { getChannelData: () => quiet } });
      });
      expect(sentFrames.some((f) => f.type === 'input_audio_buffer.commit')).toBe(true);
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      Object.defineProperty(navigator, 'mediaDevices', { value: origMediaDevices, configurable: true });
      (window as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('captures item ID and audio_end_ms BEFORE stopping playback on barge-in, wires speaker AnalyserNode, shows HiddenCallButton across bots, and writes optimistic receipt + feedback', async () => {
    const bot1 = makeAgent('bot-1', 'AlphaBot');
    const bot2 = makeAgent('bot-2', 'BetaBot');
    useRosterStore.setState({ agents: [bot1, bot2], selectedAgentId: 'bot-1' });
    useUiStore.setState({ voiceCallAgentId: 'bot-1' });
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [], 'bot-2': [] },
      openChat: vi.fn().mockResolvedValue(undefined),
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    let wsInstance: {
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
    } | null = null;

    const origWs = globalThis.WebSocket;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        wsInstance = this;
        setTimeout(() => this.onopen?.(), 0);
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;

    const audioCallEvents: string[] = [];
    const origAudio = globalThis.Audio;
    let currentFakeAudio: { currentTime: number; pause: ReturnType<typeof vi.fn> } | null = null;
    class FakeAudio {
      src: string;
      currentTime = 1.42;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      pause = vi.fn(() => {
        audioCallEvents.push('pause');
      });
      play = vi.fn().mockResolvedValue(undefined);
      constructor(src: string) {
        this.src = src;
        currentFakeAudio = this;
      }
    }
    (globalThis as unknown as { Audio: unknown }).Audio = FakeAudio;

    const origAudioCtx = window.AudioContext;
    const createMediaElementSourceSpy = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    class FakeAudioCtx {
      sampleRate = 24000;
      state = 'running';
      currentTime = 0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      createMediaElementSource = createMediaElementSourceSpy;
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(160)),
      }));
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn() }));
      createOscillator = vi.fn(() => ({
        type: 'sine',
        frequency: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioCtx;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      callId: 'call-phase-c-1',
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-barge',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    } as unknown as import('@rokbot/protocol').VoiceSessionResponse);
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
      agentId: 'bot-1',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    const feedbackSpy = vi.spyOn(api, 'submitVoiceFeedback').mockResolvedValue({ ok: true });

    try {
      render(<ChatPane />);

      // No right-side phone button in Composer
      expect(screen.queryByTestId('composer-voice-wave-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('composer-phone-btn')).not.toBeInTheDocument();

      await waitFor(() => expect(wsInstance?.onopen).toBeTruthy());
      await waitFor(() => expect(screen.getByText('通话中')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId('voice-call-timer')).toHaveTextContent('00:00'));

      // Assistant produces output item + MP3 audio -> real speaker AnalyserNode attached
      act(() => {
        wsInstance!.onmessage!({
          data: JSON.stringify({ type: 'response.created', response: { id: 'resp-1' } }),
        });
        wsInstance!.onmessage!({
          data: JSON.stringify({
            type: 'response.output_item.added',
            item: { id: 'out-item-1', role: 'assistant' },
          }),
        });
        wsInstance!.onmessage!({
          data: JSON.stringify({
            type: 'response.audio_transcript.delta',
            response_id: 'resp-1',
            delta: '正在为你处理构建状态。',
          }),
        });
        wsInstance!.onmessage!({
          data: JSON.stringify({
            type: 'response.audio.mp3',
            response_id: 'resp-1',
            item_id: 'out-item-1',
            audio: 'UklGRg==',
            mimeType: 'audio/mpeg',
          }),
        });
      });

      await waitFor(() => expect(currentFakeAudio).not.toBeNull());
      expect(createMediaElementSourceSpy).toHaveBeenCalled();

      // Trigger user speech barge-in while audio is at 1.42s
      act(() => {
        wsInstance!.onmessage!({
          data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }),
        });
      });

      expect(currentFakeAudio!.pause).toHaveBeenCalled();
      const cancelIdx = sentFrames.findIndex((f) => f.type === 'response.cancel');
      const truncIdx = sentFrames.findIndex((f) => f.type === 'conversation.item.truncate');
      expect(cancelIdx).toBeGreaterThanOrEqual(0);
      expect(truncIdx).toBeGreaterThan(cancelIdx);
      expect(sentFrames[truncIdx]).toEqual({
        type: 'conversation.item.truncate',
        item_id: 'out-item-1',
        content_index: 0,
        audio_end_ms: 1420,
      });

      // Navigate to another bot -> popup hides and green pulsing HiddenCallButton pill appears
      act(() => {
        useUiStore.getState().setVoiceCallMeta({ voiceCallElapsedSec: 65 });
        useRosterStore.getState().selectAgent('bot-2');
      });

      const hiddenPill = await screen.findByTestId('hidden-call-button');
      expect(hiddenPill).toHaveTextContent('AlphaBot');
      expect(hiddenPill).toHaveTextContent('01:05');
      expect(screen.getByTestId('hidden-call-pulse-dot').className).toContain('animate-pulse');
      expect(screen.queryByTestId('voice-call-popup-modal')).not.toBeInTheDocument();

      // Clicking HiddenCallButton switches back to bot-1 and restores overlay
      await userEvent.click(hiddenPill);
      expect(useRosterStore.getState().selectedAgentId).toBe('bot-1');
      expect(screen.getByTestId('voice-call-popup-modal')).toBeInTheDocument();

      // End call -> injects optimistic voice-call receipt; feedback sheet stays disabled
      await userEvent.click(screen.getByTestId('voice-call-end-btn'));
      expect(useUiStore.getState().voiceCallAgentId).toBeNull();
      const entries = useChatStore.getState().entriesByAgent['bot-1'] ?? [];
      expect(entries.some((e) => e.kind === 'voice-call' && (e as { callId?: string }).callId === 'call-phase-c-1')).toBe(true);

      // Post-call feedback sheet is intentionally disabled per user preference
      expect(screen.queryByTestId('voice-call-feedback-sheet')).not.toBeInTheDocument();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      (globalThis as unknown as { Audio: unknown }).Audio = origAudio;
      (window as unknown as { AudioContext: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('renders 4 turn pacing presets, persists selection, syncs session.update, and shows a manual Done-speaking commit button', async () => {
    const bot = makeAgent('bot-vad', 'VadBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-vad' });
    useUiStore.setState({ voiceCallAgentId: 'bot-vad' });
    localStorage.setItem(
      'rb:host-phase-c:voicePref:bot-vad',
      JSON.stringify({ voiceId: '', speed: 1, language: 'auto', vadPacing: 'fast' }),
    );

    const sentFrames: Array<Record<string, unknown>> = [];
    const origWs = globalThis.WebSocket;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWs;
    const origMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-vad',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    });

    try {
      render(<VoiceCallOverlay />);
      await waitFor(() => expect(screen.getByText('通话中')).toBeInTheDocument());

      // Stored fast pacing is applied on connect
      const sessionUpdates = () =>
        sentFrames.filter((f) => f.type === 'session.update') as Array<{
          session?: { turn_detection?: Record<string, unknown> | null };
        }>;
      expect(sessionUpdates()[0]?.session?.turn_detection).toEqual({
        type: 'server_vad',
        silence_duration_ms: 900,
        threshold: 0.012,
        silence_threshold: 0.008,
      });

      await userEvent.click(screen.getByTestId('voice-call-settings-btn'));
      for (const label of ['快 0.9s', '标准 1.5s', '长句 2.4s', '手动发送']) {
        expect(screen.getByText(label)).toBeInTheDocument();
      }
      expect(screen.getByTestId('voice-vad-pacing-fast')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByTestId('voice-manual-commit-btn')).not.toBeInTheDocument();

      // Switch to long 2.4s
      await userEvent.click(screen.getByTestId('voice-vad-pacing-long'));
      const afterLong = sessionUpdates();
      expect(afterLong[afterLong.length - 1]?.session?.turn_detection).toEqual({
        type: 'server_vad',
        silence_duration_ms: 2400,
        threshold: 0.012,
        silence_threshold: 0.008,
      });
      expect(JSON.parse(localStorage.getItem('rb:host-phase-c:voicePref:bot-vad') ?? '{}').vadPacing).toBe('long');

      // Switch to manual: turn_detection null and manual commit button visible
      await userEvent.click(screen.getByTestId('voice-vad-pacing-manual'));
      const afterManual = sessionUpdates();
      expect(afterManual[afterManual.length - 1]?.session?.turn_detection).toBeNull();
      expect(JSON.parse(localStorage.getItem('rb:host-phase-c:voicePref:bot-vad') ?? '{}').vadPacing).toBe('manual');

      const commitBtn = await screen.findByTestId('voice-manual-commit-btn');
      await userEvent.click(commitBtn);
      expect(sentFrames.some((f) => f.type === 'input_audio_buffer.commit')).toBe(true);
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
      Object.defineProperty(navigator, 'mediaDevices', { value: origMediaDevices, configurable: true });
    }
  });

  it('supports CloudComputerModal Copy/Paste bridge, full Quick-Keys strip with sticky modifiers, Trackpad toggle, Recenter, Help modal, holdFrame recovery, and BoxScreensaver', async () => {
    const bot = makeAgent('bot-box', 'BoxBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-box' });

    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue('pasted from host');
    Object.assign(navigator, { clipboard: { writeText, readText } });

    const statusSpy = vi
      .spyOn(api, 'getForeverBoxStatus')
      .mockResolvedValueOnce({
        agentId: 'bot-box',
        state: 'stopped',
        vncUrl: null,
      })
      .mockResolvedValue({
        agentId: 'bot-box',
        state: 'running',
        vncUrl: '/vnc/desktop/vnc.html?ticket=box-c',
      });
    const ensureSpy = vi.spyOn(api, 'ensureForeverBox').mockResolvedValue({
      agentId: 'bot-box',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=box-c',
    });

    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-box', { initialInteractive: false });
      render(<CloudComputerModal />);

      // Round 30: auto-ensures stopped box on open -> transitions directly to live Watch mode
      await waitFor(() => expect(statusSpy).toHaveBeenCalledWith('bot-box'));
      await waitFor(() => expect(ensureSpy).toHaveBeenCalledWith('bot-box'));
      expect(BoxScreensaver).toBeDefined();

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      const postMessageMock = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageMock },
        configurable: true,
      });

      // ? Help modal opens & Escape closes it cleanly
      await userEvent.click(screen.getByTestId('computer-help-btn'));
      expect(screen.getByTestId('computer-help-modal')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('computer-help-modal')).not.toBeInTheDocument();
      expect(useUiStore.getState().computerModal).not.toBeNull();

      // Take control
      await userEvent.click(screen.getByTestId('computer-take-control-btn'));
      postMessageMock.mockClear();

      // Round 30: auto-sync clipboard without manual Copy/Paste buttons on primary bar
      expect(screen.queryByTestId('computer-copy-selection-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-paste-text-btn')).not.toBeInTheDocument();
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, event: 'copySelection', text: 'copied remote text' },
          }),
        );
      });
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('copied remote text'));

      // Paste event automatically forwards text to remote (Ctrl+V)
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { getData: (t: string) => (t === 'text/plain' ? 'pasted from host' : '') },
      });
      act(() => {
        window.dispatchEvent(pasteEvent);
      });
      await waitFor(() =>
        expect(postMessageMock).toHaveBeenCalledWith(
          { rokbotVncCmd: 'pasteText', text: 'pasted from host', autoPaste: true },
          'http://127.0.0.1:18990',
        ),
      );

      // Trackpad toggle persists & posts setPointerMode
      await userEvent.click(screen.getByTestId('computer-pointer-mode-btn'));
      expect(readLocalPointerMode()).toBe('trackpad');
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'setPointerMode', mode: 'trackpad' },
        'http://127.0.0.1:18990',
      );

      // Recenter posts recenter command
      await userEvent.click(screen.getByTestId('computer-recenter-btn'));
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'recenter' },
        'http://127.0.0.1:18990',
      );

      // Quick-Keys strip: Esc, Tab, sticky Ctrl/Alt/Cmd, Arrows, Del
      await userEvent.click(screen.getByTestId('computer-quick-keys-toggle-btn'));
      expect(screen.getByTestId('computer-quick-keys-strip')).toBeInTheDocument();
      for (const id of ['esc', 'tab', 'left', 'up', 'down', 'right', 'del']) {
        expect(screen.getByTestId(`computer-key-${id}`)).toBeInTheDocument();
      }
      expect(screen.getByTestId('computer-sticky-ctrl')).toBeInTheDocument();
      expect(screen.getByTestId('computer-sticky-alt')).toBeInTheDocument();
      expect(screen.getByTestId('computer-sticky-cmd')).toBeInTheDocument();

      // Sticky Ctrl + Del sends combined Ctrl+Del and releases sticky modifier
      await userEvent.click(screen.getByTestId('computer-sticky-ctrl'));
      expect(screen.getByTestId('computer-sticky-ctrl')).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(screen.getByTestId('computer-key-del'));
      expect(postMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          rokbotVncCmd: 'sendKey',
          ctrl: true,
          keys: expect.arrayContaining(['Control_L', 'Delete']),
        }),
        'http://127.0.0.1:18990',
      );
      expect(screen.getByTestId('computer-sticky-ctrl')).toHaveAttribute('aria-pressed', 'false');

      // Reconnecting holdFrame snapshot overlay + Recover + Reconnected dismissal
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: {
              rokbotVnc: 1,
              phase: 'reconnecting',
              holdFrame: 'data:image/png;base64,iVBORw0KGgo=',
            },
          }),
        );
      });
      expect(screen.getByTestId('computer-hold-frame-overlay')).toBeInTheDocument();
      expect(screen.getByTestId('computer-hold-frame-img')).toHaveAttribute(
        'src',
        'data:image/png;base64,iVBORw0KGgo=',
      );
      await userEvent.click(screen.getByTestId('computer-recover-btn'));
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'reconnect' },
        'http://127.0.0.1:18990',
      );

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'reconnected', connected: true },
          }),
        );
      });
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });
});
