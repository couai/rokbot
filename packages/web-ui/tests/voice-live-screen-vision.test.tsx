import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(_url: string, _protocols?: string[]) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.();
    });
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: 'closed' });
  }

  emitServer(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('VoiceCallOverlay live screen vision pull & clear', () => {
  const origWs = globalThis.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeWebSocket as unknown as typeof WebSocket;

    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      callId: 'vcall-test-1',
      clientSecret: 'secret-1',
      websocketUrl: 'ws://127.0.0.1:18990/local/voice/realtime',
      model: 'gpt-4o-realtime-preview',
      voice: { id: 'alloy', voiceId: 'alloy', speed: 1.0 },
      transferTargets: [],
      handoffGreeting: 'Hi',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    } as never);
    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [{ id: 'alloy', name: 'Alloy' }],
      defaults: { voiceId: 'alloy', speed: 1.0 },
    } as never);

    useSessionStore.setState({
      lang: 'zh',
      hostId: 'host-1',
      modelSummary: null,
    } as never);

    useRosterStore.setState({
      agents: [{ id: 'bot-1', name: 'Alpha', isGroup: false, status: 'idle' }] as never,
      selectedAgentId: 'bot-1',
      upsertAgent: vi.fn(),
    } as never);

    useChatStore.setState({
      refreshTail: vi.fn().mockResolvedValue(undefined),
      upsertOptimisticVoiceReceipt: vi.fn(),
    } as never);

    useUiStore.setState({
      voiceCallAgentId: 'bot-1',
      voiceCallMinimized: false,
      pushToast: vi.fn(),
      setVoiceCallAgentId: vi.fn(),
      setVoiceCallFeedback: vi.fn(),
    } as never);
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs;
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.restoreAllMocks();
  });

  it('sends screenFramePull capability, responds to voice.request_screen_frame with requestId, and clears on disable', async () => {
    let captureCount = 0;
    const captureScreenFrame = vi.fn(async () => {
      captureCount += 1;
      return {
        ok: true,
        images: [`data:image/jpeg;base64,${btoa(`frame-${captureCount}`)}`],
        note: `app: "App${captureCount}"`,
        frameCount: captureCount,
        capturedAtMs: Date.now(),
      };
    });
    const resetVisionSession = vi.fn().mockResolvedValue(undefined);

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      voice: {
        captureScreenFrame,
        resetVisionSession,
      },
    };

    render(<VoiceCallOverlay />);

    await waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(1);
    });
    const ws = FakeWebSocket.instances[0]!;

    await waitFor(() => {
      expect(ws.sent.some((m) => m.type === 'session.update')).toBe(true);
    });
    const initUpdate = ws.sent.find((m) => m.type === 'session.update') as {
      session?: { screenVisionEnabled?: boolean; screenFramePull?: boolean };
    };
    expect(initUpdate.session?.screenFramePull).toBe(true);
    expect(initUpdate.session?.screenVisionEnabled).toBe(false);

    // Toggle live screen vision ON
    const visionBtn = await screen.findByTestId('voice-call-vision-btn');
    fireEvent.click(visionBtn);

    await waitFor(() => {
      expect(captureScreenFrame).toHaveBeenCalledTimes(1);
      expect(ws.sent.some((m) => m.type === 'input_image.update')).toBe(true);
    });

    // Server initiates on-demand pull for a fresh frame
    await act(async () => {
      ws.emitServer({
        type: 'voice.request_screen_frame',
        requestId: 'vpull-abc',
        force: true,
        reason: 'FRESH_SCREEN_QA',
      });
    });

    await waitFor(() => {
      const pullReply = ws.sent.find(
        (m) => m.type === 'input_image.update' && m.requestId === 'vpull-abc',
      );
      expect(pullReply).toBeTruthy();
      expect(pullReply?.note).toBe('app: "App2"');
      expect(String(pullReply?.image ?? '')).toContain(btoa('frame-2'));
    });

    // Toggle live screen vision OFF -> sends session.update(false) + input_image.clear
    fireEvent.click(visionBtn);
    await waitFor(() => {
      expect(ws.sent.some((m) => m.type === 'input_image.clear')).toBe(true);
      const offUpdate = [...ws.sent]
        .reverse()
        .find((m) => m.type === 'session.update') as {
        session?: { screenVisionEnabled?: boolean };
      };
      expect(offUpdate?.session?.screenVisionEnabled).toBe(false);
    });
  });

  it('resets reconnectAttempt on healthy ws.onopen so >3 separate drops across one call recover, while consecutive drops still fail', async () => {
    vi.useFakeTimers();
    try {
      render(<VoiceCallOverlay />);

      // Flush initial createVoiceSession microtasks + ws.onopen
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(FakeWebSocket.instances).toHaveLength(1);

      // Simulate 4 separate drop-and-recover cycles across a single call (> VOICE_MAX_REDIAL_ATTEMPTS = 3)
      for (let drop = 1; drop <= 4; drop += 1) {
        const currentWs = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
        await act(async () => {
          currentWs.emitServer({ type: 'session.created', session: { callId: 'vcall-test-1' } });
          currentWs.readyState = 3;
          currentWs.onclose?.({ code: 1006, reason: `drop-${drop}` });
        });
        await act(async () => {
          vi.advanceTimersByTime(1500);
          for (let j = 0; j < 6; j += 1) {
            await Promise.resolve();
          }
        });
        expect(FakeWebSocket.instances).toHaveLength(drop + 1);
      }

      // Now simulate 4 consecutive failures WITHOUT ws.onopen succeeding
      const origCtor = globalThis.WebSocket;
      class FailingWebSocket extends FakeWebSocket {
        constructor(url: string, protocols?: string[]) {
          super(url, protocols);
          this.onopen = null;
          queueMicrotask(() => {
            this.readyState = 3;
            this.onclose?.({ code: 1006, reason: 'consecutive-fail' });
          });
        }
      }

      // Drop the healthy WS first (attempt 0 -> 1)
      const lastHealthy = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
        FailingWebSocket as unknown as typeof WebSocket;

      await act(async () => {
        lastHealthy.readyState = 3;
        lastHealthy.onclose?.({ code: 1006, reason: 'drop-before-outage' });
      });

      // Attempts 1, 2, 3 fail without onopen -> 4th drop enters 'failed'
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          for (let j = 0; j < 6; j += 1) {
            await Promise.resolve();
          }
        });
      }

      expect(screen.getByTestId('voice-call-error-banner')).toBeInTheDocument();
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origCtor;
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up hidden <video> and getDisplayMedia tracks when video.play() rejects or component unmounts mid-setup', async () => {
    const origMediaDevices = navigator.mediaDevices;
    const origCreateElement = document.createElement.bind(document);

    try {
      // Case A: video.play() rejects -> no leaked <video> in document.body and track.stop() is called
      const trackStopA = vi.fn();
      const getDisplayMediaA = vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: trackStopA }],
        getVideoTracks: () => [{ stop: trackStopA, addEventListener: vi.fn() }],
      });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getDisplayMedia: getDisplayMediaA },
      });

      const createdVideos: HTMLVideoElement[] = [];
      const createElementSpy = vi
        .spyOn(document, 'createElement')
        .mockImplementation(((tagName: string, opts?: ElementCreationOptions) => {
          const el = origCreateElement(tagName, opts);
          if (tagName.toLowerCase() === 'video') {
            const vid = el as HTMLVideoElement;
            vid.play = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
            createdVideos.push(vid);
          }
          return el;
        }) as typeof document.createElement);

      const { unmount } = render(<VoiceCallOverlay />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

      const visionBtn = await screen.findByTestId('voice-call-vision-btn');
      fireEvent.click(visionBtn);

      await waitFor(() => expect(trackStopA).toHaveBeenCalledTimes(1));
      expect(createdVideos).toHaveLength(1);
      expect(document.body.contains(createdVideos[0]!)).toBe(false);

      // Case B: component unmounts while getDisplayMedia is still pending
      let resolveDisplay!: (stream: unknown) => void;
      const trackStopB = vi.fn();
      const pendingDisplayPromise = new Promise((resolve) => {
        resolveDisplay = resolve;
      });
      const getDisplayMediaB = vi.fn().mockReturnValue(pendingDisplayPromise);
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getDisplayMedia: getDisplayMediaB },
      });

      fireEvent.click(visionBtn);
      await waitFor(() => expect(getDisplayMediaB).toHaveBeenCalledTimes(1));
      unmount();

      await act(async () => {
        resolveDisplay({
          getTracks: () => [{ stop: trackStopB }],
          getVideoTracks: () => [{ stop: trackStopB, addEventListener: vi.fn() }],
        });
        await Promise.resolve();
      });

      expect(trackStopB).toHaveBeenCalledTimes(1);
      expect(createdVideos).toHaveLength(1);
      createElementSpy.mockRestore();
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: origMediaDevices,
      });
    }
  });
});
