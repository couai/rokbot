import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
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

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = () => false;
  state = 'inactive';
  mimeType = 'audio/webm';
  onstop: (() => void) | null = null;
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  emitFinalChunkOnStop: Blob | null = null;

  start = vi.fn(() => {
    this.state = 'recording';
  });

  stop = vi.fn(() => {
    if (this.emitFinalChunkOnStop) {
      this.ondataavailable?.({ data: this.emitFinalChunkOnStop });
    }
    this.state = 'inactive';
    this.onstop?.();
  });

  constructor() {
    FakeMediaRecorder.instances.push(this);
  }
}

describe('Wave 56-WC P2: Composer dictation stale partial transcribeAudio race', () => {
  const bot = makeAgent('bot-a', 'Alpha');

  beforeEach(() => {
    localStorage.clear();
    FakeMediaRecorder.instances = [];

    const trackStop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: trackStop }],
      getAudioTracks: () => [{ stop: trackStop, enabled: true }],
    } as unknown as MediaStream;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(fakeStream) },
    });
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder as unknown as typeof MediaRecorder);

    const cache = new HostLocalCache('wave56-dictation-tests');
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
      agents: [bot],
      selectedAgentId: bot.id,
      draftPreviews: {},
    } as never);
    resetChatRuntime();
    useChatStore.setState({
      entriesByAgent: {},
      draftByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
    } as never);
    useOutboxStore.setState({ items: [], processing: false, pendingKeys: new Set() });
    useUiStore.setState({ pushToast: vi.fn() } as never);

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ enabled: false } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'clearAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'saveAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'promptAcceptanceStatus').mockResolvedValue({ accepted: false });
  });

  afterEach(() => {
    cleanup();
    resetChatRuntime();
    for (const item of useOutboxStore.getState().items) {
      useOutboxStore.getState().discardItem(item.id);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ignores late partial transcribeAudio() resolution after stopDictation(true) + auto-send', async () => {
    const partialDeferred = makeDeferred<{ ok: boolean; text: string }>();
    const finalDeferred = makeDeferred<{ ok: boolean; text: string }>();
    const transcribeSpy = vi
      .spyOn(api, 'transcribeAudio')
      .mockReturnValueOnce(partialDeferred.promise as never)
      .mockReturnValueOnce(finalDeferred.promise as never);
    const sendPromptSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    render(<Composer agent={bot} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-mic-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(FakeMediaRecorder.instances).toHaveLength(1);
    const rec = FakeMediaRecorder.instances[0]!;

    // Trigger an in-flight partial transcription (>= 2048 bytes)
    await act(async () => {
      rec.ondataavailable?.({ data: new Blob([new Uint8Array(2500)], { type: 'audio/webm' }) });
      await Promise.resolve();
    });
    await waitFor(() => expect(transcribeSpy).toHaveBeenCalledTimes(1));

    // Lock dictation and click Send -> calls stopDictation(true) while partial #1 is still in-flight
    fireEvent.click(screen.getByTestId('composer-dictation-lock'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-dictation-send'));
      await Promise.resolve();
    });
    await waitFor(() => expect(transcribeSpy).toHaveBeenCalledTimes(2));

    // Final recording transcription completes and auto-sends, clearing the draft
    await act(async () => {
      finalDeferred.resolve({ ok: true, text: 'final spoken sentence' });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(sendPromptSpy).toHaveBeenCalledTimes(1);
      expect(sendPromptSpy.mock.calls[0]![0].prompt).toBe('final spoken sentence');
      expect(useChatStore.getState().draftByAgent[bot.id]?.text ?? '').toBe('');
    });

    // Now the stale partial transcribeAudio() resolves late — must NOT overwrite cleared draft!
    await act(async () => {
      partialDeferred.resolve({ ok: true, text: 'stale partial text' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useChatStore.getState().draftByAgent[bot.id]?.text ?? '').toBe('');
    expect(screen.getByTestId('composer-input')).toHaveValue('');
  });

  it('ignores late partial transcribeAudio() after stopDictation(false) and skips duplicate partial on final stop chunk', async () => {
    const partialDeferred = makeDeferred<{ ok: boolean; text: string }>();
    const finalDeferred = makeDeferred<{ ok: boolean; text: string }>();
    const transcribeSpy = vi
      .spyOn(api, 'transcribeAudio')
      .mockReturnValueOnce(partialDeferred.promise as never)
      .mockReturnValueOnce(finalDeferred.promise as never);

    render(<Composer agent={bot} />);

    // Start recording, trigger partial #1 (2500 bytes), then stop via Done button
    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-mic-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });
    const rec1 = FakeMediaRecorder.instances[0]!;

    await act(async () => {
      rec1.ondataavailable?.({ data: new Blob([new Uint8Array(2500)], { type: 'audio/webm' }) });
      await Promise.resolve();
    });
    await waitFor(() => expect(transcribeSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-dictation-stop'));
      await Promise.resolve();
    });
    await waitFor(() => expect(transcribeSpy).toHaveBeenCalledTimes(2));

    await act(async () => {
      finalDeferred.resolve({ ok: true, text: 'complete final text' });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(useChatStore.getState().draftByAgent[bot.id]?.text).toBe('complete final text');
    });

    // Stale partial resolves after final transcription -> must NOT overwrite final draft text
    await act(async () => {
      partialDeferred.resolve({ ok: true, text: 'stale partial overwrite' });
      await Promise.resolve();
    });
    expect(useChatStore.getState().draftByAgent[bot.id]?.text).toBe('complete final text');

    // Second session: MediaRecorder emits a >=2048-byte final chunk inside rec.stop() before onstop.
    // ondataavailable must still collect the chunk for onstop, without launching an extra partial request.
    transcribeSpy.mockResolvedValueOnce({ ok: true, text: 'clean single final' } as never);
    await act(async () => {
      useChatStore.getState().setDraftText(bot.id, '');
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-mic-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });
    const rec2 = FakeMediaRecorder.instances[1]!;
    rec2.emitFinalChunkOnStop = new Blob([new Uint8Array(3000)], { type: 'audio/webm' });

    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-dictation-stop'));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(useChatStore.getState().draftByAgent[bot.id]?.text).toBe('clean single final');
    });
    expect(transcribeSpy).toHaveBeenCalledTimes(3);
  });

  it('ignores late partial transcribeAudio() resolution after cancelDictation()', async () => {
    const partialDeferred = makeDeferred<{ ok: boolean; text: string }>();
    const transcribeSpy = vi
      .spyOn(api, 'transcribeAudio')
      .mockReturnValueOnce(partialDeferred.promise as never);

    render(<Composer agent={bot} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-mic-btn'));
      await Promise.resolve();
      await Promise.resolve();
    });
    const rec = FakeMediaRecorder.instances[0]!;

    await act(async () => {
      rec.ondataavailable?.({ data: new Blob([new Uint8Array(2500)], { type: 'audio/webm' }) });
      await Promise.resolve();
    });
    await waitFor(() => expect(transcribeSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-dictation-cancel'));
      await Promise.resolve();
    });

    await act(async () => {
      partialDeferred.resolve({ ok: true, text: 'cancelled partial' });
      await Promise.resolve();
    });

    expect(useChatStore.getState().draftByAgent[bot.id]?.text ?? '').toBe('');
  });
});
