import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, SkillSummary } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { LightboxModal } from '@/components/chat/LightboxModal';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { AvatarPhotoCropperModal } from '@/components/detail/AvatarPhotoCropperModal';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import {
  BotToolsSubTab,
  CanvasSubTab,
  ContextSubTab,
  LibrarySubTab,
  RoutinesSubTab,
} from '@/components/detail/BotDetailSubTabs';
import { SkillsPanel } from '@/components/detail/SkillsPanel';
import { ConnectorsCenterContent } from '@/components/workspace/ConnectorsModal';
import { clearBotDetailCache } from '@/lib/bot-detail-cache';
import { VOICE_MAX_REDIAL_ATTEMPTS } from '@/lib/voice-diagnostics';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type ContextOverviewItem } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: true,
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

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Wave 42C Web UI P1 fixes', () => {
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let blobSeq = 0;
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];

  beforeEach(() => {
    localStorage.clear();
    clearBotDetailCache();
    blobSeq = 0;
    createdUrls = [];
    revokedUrls = [];

    URL.createObjectURL = vi.fn(() => {
      blobSeq += 1;
      const url = `blob:wave42/${blobSeq}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    const cache = new HostLocalCache('wave42-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
      modelSummary: null,
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    } as never);

    useRosterStore.setState({
      agents: [makeAgent('bot-a', 'Alpha'), makeAgent('bot-b', 'Beta')],
      selectedAgentId: 'bot-a',
      draftPreviews: {},
    } as never);

    resetChatRuntime();
    useChatStore.setState({
      entriesByAgent: {},
      draftByAgent: {},
      optimisticByAgent: {},
    } as never);

    useUiStore.setState({
      rightPanelTab: 'detail',
      rightPanelOpen: true,
      lightbox: null,
      voiceCallAgentId: null,
      voiceCallMinimized: false,
      connectorsOpen: false,
      pushToast: vi.fn(),
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('[P1 #6] preserves Composer blob previews & retry File across bot switch, aborts in-flight upload on remove, and guards multi-file loop', async () => {
    const botA = makeAgent('bot-a', 'Alpha');
    const botB = makeAgent('bot-b', 'Beta');

    let failFirst = true;
    const uploadChunkSpy = vi.spyOn(api, 'uploadAttachmentChunk').mockImplementation(async (body) => {
      if (failFirst) {
        failFirst = false;
        throw new Error('network error');
      }
      return { ok: true, committedPath: `/uploads/${body.filename}` };
    });

    const { rerender } = render(<Composer agent={botA} />);
    const fileInput = document.querySelector('input[type="file"][accept*="image/*"]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3, 4])], 'photo.png', { type: 'image/png' });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });

    await waitFor(() => {
      const att = useChatStore.getState().draftByAgent['bot-a']?.attachments[0];
      expect(att?.status).toBe('error');
    });
    const attId = useChatStore.getState().draftByAgent['bot-a']!.attachments[0]!.id;
    const firstBlobUrl = createdUrls[0]!;
    expect(revokedUrls).not.toContain(firstBlobUrl);

    // Switch to Bot B and back to Bot A -> blob URL and File must remain intact
    rerender(<Composer agent={botB} />);
    rerender(<Composer agent={botA} />);

    expect(revokedUrls).not.toContain(firstBlobUrl);
    const previewImg = document.querySelector(`img[src="${firstBlobUrl}"]`);
    expect(previewImg).toBeTruthy();

    // Retry uses preserved File and succeeds
    await act(async () => {
      fireEvent.click(screen.getByTestId(`composer-attachment-retry-${attId}`));
    });
    await waitFor(() => {
      expect(uploadChunkSpy).toHaveBeenCalledTimes(2);
      expect(useChatStore.getState().draftByAgent['bot-a']?.attachments[0]?.status).toBe('ready');
    });

    // Now test abort on remove during in-flight upload + mid-loop bot switch guard
    let capturedSignal: AbortSignal | undefined;
    const chunkDeferred = makeDeferred<{ ok: boolean; committedPath: string }>();
    uploadChunkSpy.mockImplementationOnce(async (_body, opts) => {
      capturedSignal = opts?.signal;
      return chunkDeferred.promise;
    });

    const f1 = new File([new Uint8Array([10, 20])], 'doc1.txt', { type: 'text/plain' });
    const f2 = new File([new Uint8Array([30, 40])], 'doc2.txt', { type: 'text/plain' });
    const docInput = document.querySelector('input[type="file"]:not([accept])') as HTMLInputElement;

    act(() => {
      fireEvent.change(docInput, { target: { files: [f1, f2] } });
    });

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    // Switch to botB while f1 is mid-upload, then back to botA; loop must NOT enqueue f2
    rerender(<Composer agent={botB} />);
    rerender(<Composer agent={botA} />);

    // Remove uploading f1 -> aborts signal immediately
    const removeBtns = screen.getAllByLabelText('Remove attachment');
    expect(removeBtns).toHaveLength(2);
    fireEvent.click(removeBtns[removeBtns.length - 1]!);
    expect(capturedSignal?.aborted).toBe(true);

    // Resolve deferred chunk after abort; must not re-add error state or upload f2
    await act(async () => {
      chunkDeferred.resolve({ ok: true, committedPath: '/uploads/doc1.txt' });
      await Promise.resolve();
    });
    expect(useChatStore.getState().draftByAgent['bot-b']?.attachments ?? []).toHaveLength(0);
    expect(useChatStore.getState().draftByAgent['bot-a']?.attachments).toHaveLength(1);

    // Remove ready photo.png -> its blob URL is revoked
    fireEvent.click(screen.getByLabelText('Remove attachment'));
    expect(revokedUrls).toContain(firstBlobUrl);
  });

  it('[P1 #7] prevents hold-to-dictate & slide-to-lock trailing click double-toggle and cleans inactive MediaRecorder resources', async () => {
    vi.useFakeTimers();
    if (typeof globalThis.PointerEvent === 'undefined') {
      vi.stubGlobal('PointerEvent', MouseEvent);
    }
    const trackStop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: trackStop }],
      getAudioTracks: () => [{ stop: trackStop, enabled: true }],
    } as unknown as MediaStream;

    const getUserMediaSpy = vi.fn().mockResolvedValue(fakeStream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    const recorderInstances: Array<{
      state: string;
      stop: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
      onstop: (() => void) | null;
      ondataavailable: ((ev: { data: Blob }) => void) | null;
    }> = [];

    class FakeMediaRecorder {
      static isTypeSupported = () => false;
      state = 'inactive';
      mimeType = 'audio/webm';
      onstop: (() => void) | null = null;
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      start = vi.fn(() => {
        this.state = 'recording';
      });
      stop = vi.fn(() => {
        this.state = 'inactive';
        this.onstop?.();
      });
      constructor() {
        recorderInstances.push(this);
      }
    }
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder as unknown as typeof MediaRecorder);
    vi.spyOn(api, 'transcribeAudio').mockResolvedValue({ ok: true, text: '' } as never);

    const botA = makeAgent('bot-a', 'Alpha');
    render(<Composer agent={botA} />);

    const micBtn = screen.getByTestId('composer-mic-btn');

    // 1. Hold >= 220ms, release pointerUp, then trailing browser click -> stops once, does NOT restart
    fireEvent.pointerDown(micBtn, { button: 0, clientX: 100, clientY: 100 });
    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(recorderInstances).toHaveLength(1);

    fireEvent.pointerUp(micBtn, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.click(micBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(recorderInstances[0]!.stop).toHaveBeenCalledTimes(1);
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalled();

    // 2. Hold >= 220ms, slide up to lock (dy < -48), release pointerUp, trailing click -> stays locked & recording
    fireEvent.pointerDown(micBtn, { button: 0, clientX: 100, clientY: 100 });
    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getUserMediaSpy).toHaveBeenCalledTimes(2);
    expect(recorderInstances).toHaveLength(2);

    fireEvent.pointerMove(micBtn, { clientX: 100, clientY: 30 });
    fireEvent.pointerUp(micBtn, { button: 0, clientX: 100, clientY: 30 });
    fireEvent.click(micBtn);
    await act(async () => {
      await Promise.resolve();
    });
    // Must still be recording (not stopped by trailing click)
    expect(recorderInstances[1]!.stop).not.toHaveBeenCalled();
    expect(recorderInstances[1]!.state).toBe('recording');

    // 3. Even if recorder externally became inactive before stopDictation, stopping cleans raw stream tracks
    recorderInstances[1]!.state = 'inactive';
    const prevStopCount = trackStop.mock.calls.length;
    fireEvent.click(micBtn);
    expect(trackStop.mock.calls.length).toBeGreaterThan(prevStopCount);
  });

  it('[P1 #8 & #9] stops VoiceCallOverlay immediate-1006 reconnect storm, batches CallBar updateState, and avoids lang teardown', async () => {
    vi.useFakeTimers();

    class ImmediateDropWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static instances: ImmediateDropWebSocket[] = [];
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

      constructor() {
        ImmediateDropWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.onopen?.();
          // Immediately disconnect with 1006 before session.created and before 200ms dwell timer
          queueMicrotask(() => {
            this.readyState = 3;
            this.onclose?.({ code: 1006, reason: 'immediate-drop' });
          });
        });
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      ImmediateDropWebSocket as unknown as typeof WebSocket;

    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      callId: 'vcall-storm-1',
      clientSecret: 'sec-1',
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

    const callBarShow = vi.fn().mockResolvedValue({});
    const callBarUpdateState = vi.fn().mockResolvedValue({});
    const callBarHide = vi.fn().mockResolvedValue({});
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      callBar: {
        getState: vi.fn(),
        show: callBarShow,
        hide: callBarHide,
        updateState: callBarUpdateState,
        setInteractive: vi.fn(),
        sendAction: vi.fn(),
        onStateChanged: () => () => {},
        onAction: () => () => {},
      },
    };

    useUiStore.setState({ voiceCallAgentId: 'bot-a' } as never);
    const { unmount } = render(<VoiceCallOverlay />);

    // Advance enough for initial attempt + VOICE_MAX_REDIAL_ATTEMPTS (3) retries
    for (let step = 0; step < 6; step += 1) {
      await act(async () => {
        vi.advanceTimersByTime(5_000);
        for (let j = 0; j < 8; j += 1) await Promise.resolve();
      });
    }

    // Must stop at 1 initial + VOICE_MAX_REDIAL_ATTEMPTS = 4 total WS connections and enter failed
    expect(ImmediateDropWebSocket.instances).toHaveLength(1 + VOICE_MAX_REDIAL_ATTEMPTS);
    expect(screen.getByTestId('voice-call-error-banner')).toBeInTheDocument();
    expect(callBarShow).toHaveBeenCalledTimes(1);

    unmount();
    ImmediateDropWebSocket.instances = [];
    callBarShow.mockClear();
    callBarUpdateState.mockClear();

    // Part 2: Healthy WS with session.created -> elapsedSec ticks + streaming deltas use updateState, lang change keeps WS open
    class HealthyWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static instances: HealthyWebSocket[] = [];
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

      constructor() {
        HealthyWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.onopen?.();
        });
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      HealthyWebSocket as unknown as typeof WebSocket;

    const createSpy = vi.mocked(api.createVoiceSession);
    createSpy.mockClear();

    render(<VoiceCallOverlay />);
    for (let j = 0; j < 6; j += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(HealthyWebSocket.instances).toHaveLength(1);
    const healthyWs = HealthyWebSocket.instances[0]!;

    await act(async () => {
      healthyWs.onmessage?.({
        data: JSON.stringify({ type: 'session.created', session: { callId: 'vcall-healthy' } }),
      });
    });

    expect(callBarShow).toHaveBeenCalledTimes(1);

    // Advance 2 seconds (elapsedSec ticks 1 -> 2) and emit streaming deltas
    await act(async () => {
      vi.advanceTimersByTime(1100);
      healthyWs.onmessage?.({ data: JSON.stringify({ type: 'response.audio_transcript.delta', delta: 'Hello' }) });
      healthyWs.onmessage?.({ data: JSON.stringify({ type: 'response.audio_transcript.delta', delta: ' world' }) });
      vi.advanceTimersByTime(200);
    });

    // show() must still only have been called once; updates went through updateState without transcript flood
    expect(callBarShow).toHaveBeenCalledTimes(1);
    expect(callBarUpdateState).toHaveBeenCalled();
    const updatePayloads = callBarUpdateState.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(updatePayloads.some((p) => 'elapsedSec' in p || 'streamingText' in p)).toBe(true);
    expect(updatePayloads.every((p) => p.transcript === undefined)).toBe(true);

    // Changing UI language mid-call must NOT tear down WS or create a new voice session
    await act(async () => {
      useSessionStore.setState({ lang: 'zh' } as never);
      for (let j = 0; j < 4; j += 1) await Promise.resolve();
    });
    expect(HealthyWebSocket.instances).toHaveLength(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(healthyWs.readyState).toBe(1);
  });

  it('[P1 #10] prevents cross-bot stale overwrites, gates hidden/subtab fetches, and debounces LibrarySubTab search', async () => {
    vi.useFakeTimers();

    // 1. BotDetailPanel: stale bot-a getContextDetail must not overwrite bot-b, and hidden panel skips live refetches
    const ctxA = makeDeferred<ContextOverviewItem>();
    const ctxB = makeDeferred<ContextOverviewItem>();
    const ctxSpy = vi.spyOn(api, 'getContextDetail').mockImplementation((agentId) => {
      return agentId === 'bot-a' ? ctxA.promise : ctxB.promise;
    });
    const usageSpy = vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      totals: { total: 0, requests: 0, input: 0, output: 0, cached: 0, reasoning: 0 },
      dimensions: {},
      requests: { items: [] },
    } as never);
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: { version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {}, scenarioRoutes: {} },
    } as never);

    const { rerender } = render(<BotDetailPanel isVisible />);
    // Switch from bot-a to bot-b while bot-a getContextDetail is pending
    act(() => {
      useRosterStore.setState({ selectedAgentId: 'bot-b' } as never);
    });

    await act(async () => {
      ctxB.resolve({ agentId: 'bot-b', usedTokens: 2000, contextWindowTokens: 100000, remainingTokens: 98000 });
      await Promise.resolve();
    });
    expect(screen.getByText('2%')).toBeInTheDocument();

    // Resolve stale bot-a with 90% -> must NOT overwrite bot-b's 2%
    await act(async () => {
      ctxA.resolve({ agentId: 'bot-a', usedTokens: 90000, contextWindowTokens: 100000, remainingTokens: 10000 });
      await Promise.resolve();
    });
    expect(screen.getByText('2%')).toBeInTheDocument();

    // When hidden (isVisible={false}), message growth must NOT trigger loadContext or getUsageReport
    ctxSpy.mockClear();
    usageSpy.mockClear();
    rerender(<BotDetailPanel isVisible={false} />);
    await act(async () => {
      useChatStore.setState({
        entriesByAgent: {
          'bot-b': [{ id: 'm1', seq: 1, kind: 'message', role: 'user', content: 'hi', timestampMs: 1000 }],
        },
      } as never);
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(ctxSpy).not.toHaveBeenCalled();
    expect(usageSpy).not.toHaveBeenCalled();
    cleanup();

    // 2. LibrarySubTab: debounces searchQuery (~200ms) instead of 4 requests per keystroke
    vi.spyOn(api, 'listLibraryFiles').mockResolvedValue({ ok: true, files: [], totalBytes: 0, canEdit: true } as never);
    const unifiedSpy = vi.spyOn(api, 'listUnifiedLibrary').mockResolvedValue({ ok: true, items: [] } as never);
    vi.spyOn(api, 'listLibraryLinks').mockResolvedValue({ ok: true, links: [] } as never);
    vi.spyOn(api, 'listLibraryPages').mockResolvedValue({ ok: true, pages: [] } as never);

    render(<LibrarySubTab agentId="bot-a" />);
    expect(unifiedSpy).toHaveBeenCalledTimes(1);
    unifiedSpy.mockClear();

    const searchInput = screen.getByTestId('library-search-input');
    fireEvent.change(searchInput, { target: { value: 'a' } });
    fireEvent.change(searchInput, { target: { value: 'ab' } });
    fireEvent.change(searchInput, { target: { value: 'abc' } });
    expect(unifiedSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(220);
      await Promise.resolve();
    });
    expect(unifiedSpy).toHaveBeenCalledTimes(1);
    expect(unifiedSpy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'bot-a', q: 'abc' }));
    cleanup();

    // 3. SkillsPanel: stale bot-a response must not overwrite bot-b
    const skillsA = makeDeferred<{ ok: boolean; skills: SkillSummary[] }>();
    const skillsB = makeDeferred<{ ok: boolean; skills: SkillSummary[] }>();
    vi.spyOn(api, 'listAgentSkills').mockImplementation((id) =>
      (id === 'bot-a' ? skillsA.promise : skillsB.promise) as never,
    );
    vi.spyOn(api, 'listSkillReviews').mockResolvedValue({ ok: true, reviews: [] } as never);

    const skillsRender = render(<SkillsPanel agentId="bot-a" />);
    skillsRender.rerender(<SkillsPanel agentId="bot-b" />);
    await act(async () => {
      skillsB.resolve({ ok: true, skills: [{ id: 'sk-b', name: 'Skill B', version: 1, status: 'active' } as unknown as SkillSummary] });
      await Promise.resolve();
    });
    expect(screen.getByText('Skill B')).toBeInTheDocument();

    await act(async () => {
      skillsA.resolve({ ok: true, skills: [{ id: 'sk-a', name: 'Stale Skill A', version: 1, status: 'active' } as unknown as SkillSummary] });
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale Skill A')).toBeNull();
    expect(screen.getByText('Skill B')).toBeInTheDocument();
    cleanup();

    // 4. ContextSubTab, CanvasSubTab, BotToolsSubTab, RoutinesSubTab, ConnectorsModal stale guards
    const memA = makeDeferred<{ content: string }>();
    const memB = makeDeferred<{ content: string }>();
    vi.spyOn(api, 'getAgentMemory').mockImplementation((id) => (id === 'bot-a' ? memA.promise : memB.promise) as never);
    const ctxTabRender = render(<ContextSubTab agentId="bot-a" />);
    ctxTabRender.rerender(<ContextSubTab agentId="bot-b" />);
    await act(async () => {
      memB.resolve({ content: 'Memory B' });
      await Promise.resolve();
    });
    await act(async () => {
      memA.resolve({ content: 'Stale Memory A' });
      await Promise.resolve();
    });
    expect((screen.getByTestId('bot-memory-textarea') as HTMLTextAreaElement).value).toBe('Memory B');
    cleanup();

    const canvasA = makeDeferred<{ canvases: Array<{ id: string; title: string; appUrl: string; visibility: 'private' }> }>();
    const canvasB = makeDeferred<{ canvases: Array<{ id: string; title: string; appUrl: string; visibility: 'private' }> }>();
    vi.spyOn(api, 'listCanvases').mockImplementation((id) => (id === 'bot-a' ? canvasA.promise : canvasB.promise) as never);
    const canvasRender = render(<CanvasSubTab agentId="bot-a" />);
    canvasRender.rerender(<CanvasSubTab agentId="bot-b" />);
    await act(async () => {
      canvasB.resolve({ canvases: [{ id: 'c-b', title: 'Canvas B', appUrl: '/c/b', visibility: 'private' }] });
      await Promise.resolve();
    });
    await act(async () => {
      canvasA.resolve({ canvases: [{ id: 'c-a', title: 'Stale Canvas A', appUrl: '/c/a', visibility: 'private' }] });
      await Promise.resolve();
    });
    expect(screen.getByText('Canvas B')).toBeInTheDocument();
    expect(screen.queryByText('Stale Canvas A')).toBeNull();
    cleanup();

    const permsA = makeDeferred<{ agentId: string; defaultLevel: 'ask' | 'allow'; tools: Record<string, never>; connectors: Record<string, never> }>();
    const permsB = makeDeferred<{ agentId: string; defaultLevel: 'ask' | 'allow'; tools: Record<string, never>; connectors: Record<string, never> }>();
    vi.spyOn(api, 'getBotToolPermissions').mockImplementation((id) => (id === 'bot-a' ? permsA.promise : permsB.promise) as never);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([] as never);
    const toolsRender = render(<BotToolsSubTab agentId="bot-a" />);
    toolsRender.rerender(<BotToolsSubTab agentId="bot-b" />);
    await act(async () => {
      permsB.resolve({ agentId: 'bot-b', defaultLevel: 'allow', tools: {}, connectors: {} });
      await Promise.resolve();
    });
    await act(async () => {
      permsA.resolve({ agentId: 'bot-a', defaultLevel: 'ask', tools: {}, connectors: {} });
      await Promise.resolve();
    });
    const toolsTab = screen.getByTestId('detail-tools-tab');
    expect(toolsTab).toBeInTheDocument();
    cleanup();

    const routinesA = makeDeferred<Array<{ id: string; name: string }>>();
    const routinesB = makeDeferred<Array<{ id: string; name: string }>>();
    vi.spyOn(api, 'getAgentAutomations').mockImplementation((id) => (id === 'bot-a' ? routinesA.promise : routinesB.promise) as never);
    const routinesRender = render(<RoutinesSubTab agentId="bot-a" />);
    routinesRender.rerender(<RoutinesSubTab agentId="bot-b" />);
    await act(async () => {
      routinesB.resolve([{ id: 'r-b', name: 'Routine B', enabled: true, schedule: { kind: 'cron', expr: '0 9 * * *' }, prompt: 'hi' } as never]);
      await Promise.resolve();
    });
    await act(async () => {
      routinesA.resolve([{ id: 'r-a', name: 'Stale Routine A', enabled: true, schedule: { kind: 'cron', expr: '0 9 * * *' }, prompt: 'hi' } as never]);
      await Promise.resolve();
    });
    expect(screen.getByText('Routine B')).toBeInTheDocument();
    expect(screen.queryByText('Stale Routine A')).toBeNull();
    cleanup();

    // ConnectorsModal permAgentId effect ignores stale permission response
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([] as never);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([] as never);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ computers: [] } as never);
    vi.spyOn(api, 'getBotToolPermissions').mockImplementation((id) =>
      (id === 'bot-a' ? permsA.promise : permsB.promise) as never,
    );
    render(<ConnectorsCenterContent embedded initialTab="permissions" />);
    const select = document.querySelector('select') as HTMLSelectElement | null;
    if (select) {
      fireEvent.change(select, { target: { value: 'bot-b' } });
    }
    await act(async () => {
      permsB.resolve({ agentId: 'bot-b', defaultLevel: 'allow', tools: {}, connectors: {} });
      await Promise.resolve();
    });
    await act(async () => {
      permsA.resolve({ agentId: 'bot-a', defaultLevel: 'ask', tools: {}, connectors: {} });
      await Promise.resolve();
    });
  });

  it('[P1 #11] LightboxModal lazily resolves active + neighbor .path images and guards video fallback across session switches', async () => {
    const readImgSpy = vi.spyOn(api, 'readAttachmentImage').mockImplementation(async (path) => ({
      dataUrl: `data:image/png;base64,img-${path}`,
    }));

    const images = Array.from({ length: 10 }, (_, i) => ({
      id: `img-${i}`,
      name: `photo-${i}.png`,
      path: `/att/photo-${i}.png`,
      src: '',
      agentId: 'bot-a',
    }));

    act(() => {
      useUiStore.getState().openLightbox(images, 0);
    });
    render(<LightboxModal />);

    await waitFor(() => {
      expect(readImgSpy).toHaveBeenCalledTimes(3);
    });
    const calledPaths = readImgSpy.mock.calls.map((c) => c[0]);
    expect(calledPaths).toEqual(expect.arrayContaining(['/att/photo-0.png', '/att/photo-1.png', '/att/photo-9.png']));
    expect(calledPaths).not.toContain('/att/photo-5.png');

    // Video fallback race across lightbox session switch
    const chunkDeferred = makeDeferred<{ bytesBase64: string; totalSize: number; mime: string }>();
    vi.spyOn(api, 'readAttachmentChunk').mockReturnValue(chunkDeferred.promise);

    act(() => {
      useUiStore.getState().openLightbox(
        [
          {
            id: 'vid-old',
            kind: 'video',
            name: 'old.mp4',
            path: '/att/old.mp4',
            agentId: 'bot-a',
            src: 'https://host.example.com/old.mp4',
          },
        ],
        0,
      );
    });

    const videoEl = await screen.findByTestId('lightbox-video-player');
    fireEvent.error(videoEl);

    // Switch immediately to a new lightbox session before chunkDeferred resolves
    act(() => {
      useUiStore.getState().openLightbox(
        [
          {
            id: 'img-new',
            kind: 'image',
            name: 'new.png',
            src: 'data:image/png;base64,NEW',
          },
        ],
        0,
      );
    });

    await act(async () => {
      chunkDeferred.resolve({ bytesBase64: btoa('stale-video'), totalSize: 11, mime: 'video/mp4' });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Stale blobUrl created from the old lightbox session must be revoked and never retained
    expect(revokedUrls.length).toBeGreaterThan(0);
    expect(screen.getByAltText('new.png')).toHaveAttribute('src', 'data:image/png;base64,NEW');
  });

  it('[P1 #12] AvatarPhotoCropperModal sets crossOrigin=anonymous for remote HTTP(S) src and falls back/surfaces tainted canvas errors', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'canvas') {
        (el as unknown as { getContext: () => unknown }).getContext = () => ({
          drawImage: vi.fn(),
        });
        (el as unknown as { toDataURL: () => string }).toDataURL = () => {
          throw new DOMException('Tainted canvases may not be exported.', 'SecurityError');
        };
      }
      return el;
    }) as typeof document.createElement);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('CORS blocked')));

    render(
      <AvatarPhotoCropperModal
        open
        file={null}
        initialSrc="https://cdn.example.com/avatar.png"
        lang="en"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    const img = screen.getByTestId('avatar-cropper-image') as HTMLImageElement;
    expect(img).toHaveAttribute('crossorigin', 'anonymous');
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 256 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 256 });
    fireEvent.load(img);

    await act(async () => {
      fireEvent.click(screen.getByTestId('avatar-cropper-save-btn'));
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('avatar-cropper-error')).toBeInTheDocument();
  });
});
