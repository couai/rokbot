import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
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

describe('VoiceCallOverlay gapless Web Audio scheduling', () => {
  const origWs = globalThis.WebSocket;
  const origAudioCtx = window.AudioContext;

  let wsInstance: {
    readyState: number;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
  } | null = null;
  let sentFrames: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    localStorage.clear();
    sentFrames = [];
    wsInstance = null;
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-smooth',
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'SmoothBot')],
      selectedAgentId: 'bot-1',
    });
    useUiStore.setState({
      voiceCallAgentId: 'bot-1',
      voiceCallPhase: 'connecting',
      voiceCallElapsedSec: 0,
      voiceCallMinimized: false,
      toasts: [],
    });

    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      send = vi.fn((raw: string) => {
        try {
          sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          // ignore
        }
      });
      close = vi.fn();
      constructor() {
        wsInstance = this;
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: 'conversation.created' }) });
        }, 0);
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      callId: 'call-smooth-1',
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-smooth',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    } as unknown as import('@rokbot/protocol').VoiceSessionResponse);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    globalThis.WebSocket = origWs;
    window.AudioContext = origAudioCtx;
  });

  it('schedules multiple MP3 chunks gaplessly in FIFO order via decodeAudioData and cancels on barge-in', async () => {
    const started: Array<{ label: string; startAt: number; duration: number; stopped: boolean; onended: (() => void) | null }> = [];
    let decodeCallIdx = 0;
    let releaseFirstDecode!: (buf: AudioBuffer) => void;

    class GaplessAudioCtx {
      sampleRate = 24000;
      state = 'running';
      currentTime = 1.0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
      }));
      decodeAudioData = vi.fn((_ab: ArrayBuffer) => {
        const idx = decodeCallIdx++;
        if (idx === 0) {
          return new Promise<AudioBuffer>((resolve) => {
            releaseFirstDecode = resolve;
          });
        }
        // Second chunk resolves immediately (faster than first!) — must still play SECOND
        return Promise.resolve({ duration: 0.4, label: 'chunk-2' } as unknown as AudioBuffer);
      });
      createBufferSource = vi.fn(() => {
        const node = {
          buffer: null as unknown as { duration: number; label?: string },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn((when = 0) => {
            started.push({
              label: node.buffer?.label ?? 'pcm',
              startAt: when,
              duration: node.buffer?.duration ?? 0,
              stopped: false,
              onended: node.onended,
            });
          }),
          stop: vi.fn(() => {
            const entry = started.find((s) => s.label === node.buffer?.label);
            if (entry) entry.stopped = true;
          }),
        };
        return node;
      });
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = GaplessAudioCtx;

    render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstance?.onmessage).toBeTruthy());

    act(() => {
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.created', response: { id: 'resp-g1' } }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.output_item.added', item: { id: 'item-g1' } }) });
      wsInstance!.onmessage!({
        data: JSON.stringify({ type: 'response.audio.mp3', response_id: 'resp-g1', item_id: 'item-g1', audio: 'SUQzAw==' }),
      });
      wsInstance!.onmessage!({
        data: JSON.stringify({ type: 'response.audio.mp3', response_id: 'resp-g1', item_id: 'item-g1', audio: 'SUQzBA==' }),
      });
    });

    // Even before first decode finishes, second chunk MUST NOT overtake
    await waitFor(() => expect(typeof releaseFirstDecode).toBe('function'));
    expect(started).toHaveLength(0);

    await act(async () => {
      releaseFirstDecode({ duration: 0.6, label: 'chunk-1' } as unknown as AudioBuffer);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(started).toHaveLength(2);
    expect(started[0]!.label).toBe('chunk-1');
    expect(started[1]!.label).toBe('chunk-2');
    // Gapless back-to-back timeline: chunk-2 starts at EXACT end of chunk-1
    expect(started[0]!.startAt).toBeCloseTo(1.03, 5);
    expect(started[1]!.startAt).toBeCloseTo(started[0]!.startAt + 0.6, 5);

    // Barge-in stops all scheduled Web Audio sources immediately
    act(() => {
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
    });
    expect(started.every((s) => s.stopped)).toBe(true);
    expect(sentFrames.some((f) => f.type === 'response.cancel')).toBe(true);
  });

  it('streams PCM16 response.audio.delta seamlessly, emits response.playback.done on drain, and skips duplicate synthesizeSpeech', async () => {
    const synthSpy = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue({ audio: '', mimeType: 'audio/mpeg' });
    const scheduledSources: Array<{ startAt: number; duration: number; onended: (() => void) | null }> = [];

    class PcmAudioCtx {
      sampleRate = 24000;
      state = 'running';
      currentTime = 2.0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
      }));
      decodeAudioData = vi.fn();
      createBuffer = vi.fn((_ch: number, len: number, sr: number) => ({
        duration: len / sr,
        copyToChannel: vi.fn(),
      }));
      createBufferSource = vi.fn(() => {
        const node = {
          buffer: null as unknown as { duration: number },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn((when = 0) => {
            scheduledSources.push({ startAt: when, duration: node.buffer.duration, onended: node.onended });
          }),
          stop: vi.fn(),
        };
        return node;
      });
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = PcmAudioCtx;

    // 4800 PCM16 samples = 200ms @ 24kHz
    const pcm = new Int16Array(4800).fill(1500);
    const bytes = new Uint8Array(pcm.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
    const pcmB64 = btoa(bin);

    render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstance?.onmessage).toBeTruthy());

    act(() => {
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.created', response: { id: 'resp-p1' } }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.output_item.added', item: { id: 'item-p1' } }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio_transcript.delta', response_id: 'resp-p1', delta: '流式语音回复测试。' }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio.delta', response_id: 'resp-p1', item_id: 'item-p1', delta: pcmB64 }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio.delta', response_id: 'resp-p1', item_id: 'item-p1', delta: pcmB64 }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.done', response: { id: 'resp-p1', status: 'completed' } }) });
    });

    expect(scheduledSources).toHaveLength(2);
    expect(scheduledSources[0]!.startAt).toBeCloseTo(2.03, 5);
    expect(scheduledSources[1]!.startAt).toBeCloseTo(2.23, 5);
    // Must NOT replay via REST synthesizeSpeech!
    expect(synthSpy).not.toHaveBeenCalled();
    // Playback done not sent until final buffer finishes
    expect(sentFrames.some((f) => f.type === 'response.playback.done')).toBe(false);

    act(() => {
      scheduledSources[0]!.onended?.();
    });
    expect(sentFrames.some((f) => f.type === 'response.playback.done')).toBe(false);

    act(() => {
      scheduledSources[1]!.onended?.();
    });
    expect(sentFrames.some((f) => f.type === 'response.playback.done' && f.item_id === 'item-p1')).toBe(true);
  });

  it('ignores stale cancelled response audio/done frames after barge-in, preserves caller-speaking, and renders barge-in ASR text', async () => {
    const synthSpy = vi.spyOn(api, 'synthesizeSpeech').mockResolvedValue({ audio: 'SUQzAw==', mimeType: 'audio/mpeg' });
    const startedSources: Array<{ stopped: boolean }> = [];

    class BargeAudioCtx {
      sampleRate = 24000;
      state = 'running';
      currentTime = 3.0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
      }));
      decodeAudioData = vi.fn(() => Promise.resolve({ duration: 0.5 } as unknown as AudioBuffer));
      createBuffer = vi.fn((_ch: number, len: number, sr: number) => ({
        duration: len / sr,
        copyToChannel: vi.fn(),
      }));
      createBufferSource = vi.fn(() => {
        const entry = { stopped: false };
        return {
          buffer: null as unknown as { duration: number },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(() => {
            startedSources.push(entry);
          }),
          stop: vi.fn(() => {
            entry.stopped = true;
          }),
        };
      });
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = BargeAudioCtx;

    const pcm = new Int16Array(2400).fill(1200);
    const bytes = new Uint8Array(pcm.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
    const pcmB64 = btoa(bin);

    const { getByTestId } = render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstance?.onmessage).toBeTruthy());

    act(() => {
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.created', response: { id: 'resp-cancel-1' } }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.output_item.added', item: { id: 'item-cancel-1' } }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio_transcript.delta', response_id: 'resp-cancel-1', item_id: 'item-cancel-1', delta: '正在播放的旧回复。' }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio.delta', response_id: 'resp-cancel-1', item_id: 'item-cancel-1', delta: pcmB64 }) });
    });
    expect(startedSources).toHaveLength(1);

    // Trigger barge-in
    act(() => {
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
    });
    expect(startedSources[0]!.stopped).toBe(true);
    expect(getByTestId('voice-call-level-bar').getAttribute('data-activity')).toBe('caller-speaking');

    // Late in-flight frames from the cancelled response arrive (including unnamed audio + response.done)
    await act(async () => {
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.cancelled', response_id: 'resp-cancel-1', item_id: 'item-cancel-1' }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio.delta', response_id: 'resp-cancel-1', item_id: 'item-cancel-1', delta: pcmB64 }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio.mp3', response_id: 'resp-cancel-1', item_id: 'item-cancel-1', audio: 'SUQzAw==' }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.audio.delta', delta: pcmB64 }) });
      wsInstance!.onmessage!({ data: JSON.stringify({ type: 'response.done', response: { id: 'resp-cancel-1', status: 'completed' } }) });
      await new Promise((r) => setTimeout(r, 15));
    });

    // Stale audio/done MUST NOT restart playback, emit response.playback.done, call synthesizeSpeech, or clobber caller-speaking
    expect(startedSources).toHaveLength(1);
    expect(sentFrames.some((f) => f.type === 'response.playback.done')).toBe(false);
    expect(synthSpy).not.toHaveBeenCalled();
    expect(getByTestId('voice-call-level-bar').getAttribute('data-activity')).toBe('caller-speaking');

    // Barge-in ASR transcript arrives and renders cleanly in the live transcript
    act(() => {
      wsInstance!.onmessage!({
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'user-barge-1',
          transcript: '停一下换个话题',
        }),
      });
    });
    expect(getByTestId('voice-call-rolling-caption').textContent).toContain('停一下换个话题');
  });
});
