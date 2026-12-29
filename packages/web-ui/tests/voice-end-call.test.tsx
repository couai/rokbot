import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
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

describe('VoiceCallOverlay EndVoiceCall / voice.ended handling', () => {
  const origWs = globalThis.WebSocket;
  const origAudioCtx = window.AudioContext;

  let wsInstances: Array<{
    readyState: number;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
  }> = [];
  let sentFrames: Array<Record<string, unknown>> = [];
  let startedSources: Array<{ onended: (() => void) | null; stop: ReturnType<typeof vi.fn> }> = [];
  let createSessionSpy: { mock: { calls: unknown[] } };
  let setVoiceCallAgentIdSpy: ReturnType<typeof vi.fn>;
  let pushToastSpy: ReturnType<typeof vi.fn>;
  let upsertReceiptSpy: ReturnType<typeof vi.fn>;
  let refreshTailSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    wsInstances = [];
    sentFrames = [];
    startedSources = [];
    setVoiceCallAgentIdSpy = vi.fn((next: string | null) => {
      useUiStore.setState({ voiceCallAgentId: next });
    });
    pushToastSpy = vi.fn();
    upsertReceiptSpy = vi.fn();
    refreshTailSpy = vi.fn().mockResolvedValue(undefined);

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-end',
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha')],
      selectedAgentId: 'bot-1',
    });
    useChatStore.setState({
      upsertOptimisticVoiceReceipt: upsertReceiptSpy,
      refreshTail: refreshTailSpy,
    } as never);
    useUiStore.setState({
      voiceCallAgentId: 'bot-1',
      voiceCallPhase: 'connecting',
      voiceCallElapsedSec: 0,
      voiceCallMinimized: false,
      toasts: [],
      setVoiceCallAgentId: setVoiceCallAgentIdSpy,
      pushToast: pushToastSpy,
    } as never);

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
      close = vi.fn(() => {
        this.readyState = 3;
      });
      constructor() {
        wsInstances.push(this);
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: 'session.created', session: { callId: 'call-end-web' } }) });
        });
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;

    class MockAudioCtx {
      sampleRate = 24000;
      state = 'running';
      currentTime = 0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
      }));
      createBuffer = vi.fn((_ch: number, len: number) => ({
        duration: len / 24000,
        copyToChannel: vi.fn(),
      }));
      createBufferSource = vi.fn(() => {
        const node = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(() => {
            startedSources.push(node);
          }),
          stop: vi.fn(),
        };
        return node;
      });
    }
    window.AudioContext = MockAudioCtx as unknown as typeof AudioContext;

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({ voices: [], defaults: { voiceId: '', speed: 1 } });
    createSessionSpy = vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      callId: 'call-end-web',
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-end',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    } as unknown as import('@rokbot/protocol').VoiceSessionResponse);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.WebSocket = origWs;
    window.AudioContext = origAudioCtx;
  });

  it('waits for in-flight PCM playback to drain on voice.ended, sends playback.done, records agent-ended receipt, toasts, and does not reconnect', async () => {
    render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0]!;

    // Emit a short non-zero PCM chunk + response.done + voice.ended
    const pcmBytes = new Uint8Array(16);
    pcmBytes[0] = 0x10;
    pcmBytes[1] = 0x20;
    const pcmB64 = btoa(String.fromCharCode(...pcmBytes));

    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'response.created', response: { id: 'resp-1' } }) });
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'response.output_item.added',
          response_id: 'resp-1',
          item: { id: 'item-1', role: 'assistant' },
        }),
      });
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'response.audio_transcript.delta',
          response_id: 'resp-1',
          item_id: 'item-1',
          delta: '拜拜啦',
        }),
      });
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp-1',
          item_id: 'item-1',
          delta: pcmB64,
        }),
      });
      ws.onmessage?.({ data: JSON.stringify({ type: 'response.done', response: { id: 'resp-1' } }) });
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'voice.ended',
          callId: 'call-end-web',
          agentId: 'bot-1',
          endedBy: 'agent',
          reason: 'bye',
          waitForPlayback: true,
          item_id: 'item-1',
        }),
      });
    });

    expect(startedSources.length).toBe(1);
    // Must stay live while farewell audio is still playing
    expect(setVoiceCallAgentIdSpy).not.toHaveBeenCalledWith(null);

    // Finish playback -> sends response.playback.done and finalizes ~180ms later
    act(() => {
      startedSources[0]!.onended?.();
    });

    expect(sentFrames.some((f) => f.type === 'response.playback.done' && f.item_id === 'item-1')).toBe(true);

    await waitFor(() => expect(setVoiceCallAgentIdSpy).toHaveBeenCalledWith(null), { timeout: 1000 });
    expect(upsertReceiptSpy).toHaveBeenCalledWith(
      'bot-1',
      expect.objectContaining({
        callId: 'call-end-web',
        ending: 'agent-ended',
      }),
    );
    expect(pushToastSpy).toHaveBeenCalledWith(expect.stringContaining('Alpha'), 'info');
    expect(createSessionSpy).toHaveBeenCalledTimes(1);
  });

  it('closes cleanly without reconnecting when voice.ended arrives while idle', async () => {
    render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0]!;

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'voice.ended',
          callId: 'call-end-web',
          agentId: 'bot-1',
          endedBy: 'agent',
          waitForPlayback: false,
        }),
      });
    });

    await waitFor(() => expect(setVoiceCallAgentIdSpy).toHaveBeenCalledWith(null), { timeout: 1000 });
    expect(upsertReceiptSpy).toHaveBeenCalledWith(
      'bot-1',
      expect.objectContaining({
        callId: 'call-end-web',
        ending: 'agent-ended',
      }),
    );
    expect(pushToastSpy).toHaveBeenCalledWith(expect.stringContaining('Alpha'), 'info');
    expect(createSessionSpy).toHaveBeenCalledTimes(1);
  });

  it('dismisses overlay cleanly on normal WS close (code 1000) instead of stalling in ending phase', async () => {
    render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0]!;

    act(() => {
      ws.onclose?.({ code: 1000, reason: 'Normal close' });
    });

    await waitFor(() => expect(setVoiceCallAgentIdSpy).toHaveBeenCalledWith(null), { timeout: 1000 });
    expect(upsertReceiptSpy).toHaveBeenCalledWith(
      'bot-1',
      expect.objectContaining({
        callId: 'call-end-web',
        ending: 'remote-closed',
      }),
    );
    expect(createSessionSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps overlay live on normal WS close (code 1000) until in-flight audio drains', async () => {
    render(<VoiceCallOverlay />);
    await waitFor(() => expect(wsInstances.length).toBe(1));
    const ws = wsInstances[0]!;

    const pcmBytes = new Uint8Array(16);
    pcmBytes[0] = 0x10;
    pcmBytes[1] = 0x20;
    const pcmB64 = btoa(String.fromCharCode(...pcmBytes));

    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'response.created', response: { id: 'resp-close' } }) });
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp-close',
          item_id: 'item-close',
          delta: pcmB64,
        }),
      });
      ws.onmessage?.({ data: JSON.stringify({ type: 'response.done', response: { id: 'resp-close' } }) });
      ws.onclose?.({ code: 1000, reason: 'Normal close' });
    });

    expect(startedSources.length).toBe(1);
    expect(setVoiceCallAgentIdSpy).not.toHaveBeenCalledWith(null);

    act(() => {
      startedSources[0]!.onended?.();
    });

    await waitFor(() => expect(setVoiceCallAgentIdSpy).toHaveBeenCalledWith(null), { timeout: 1000 });
    expect(upsertReceiptSpy).toHaveBeenCalledWith(
      'bot-1',
      expect.objectContaining({
        callId: 'call-end-web',
        ending: 'remote-closed',
      }),
    );
  });
});
