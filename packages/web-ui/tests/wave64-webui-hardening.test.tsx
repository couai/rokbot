import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AudioWaveformBubble,
  audioPlaybackCoordinator,
} from '@/components/chat/AudioWaveformBubble';
import { TemplatesModal } from '@/components/workspace/TemplatesModal';
import { useTtsStore } from '@/lib/tts-player';
import {
  getActiveVoiceReplayKey,
  stopActiveVoiceReplay,
  toggleVoiceTurnReplay,
} from '@/lib/voice-replay';
import { HostLocalCache } from '@/storage/local-cache';
import { useRosterStore } from '@/stores/roster-store';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type ActivityInboxItem } from '@/transport';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAccount(id: string, gatewayUrl: string) {
  return {
    id,
    label: id,
    gatewayUrl,
    token: `tok-${id}`,
    deviceId: `dev-${id}`,
    pairedAt: 1,
  };
}

function makeActivityItem(id: string, status: 'unread' | 'read' = 'unread'): ActivityInboxItem {
  return {
    id,
    userId: 'user-a',
    agentId: 'bot-a',
    kind: 'automation',
    title: `Activity ${id}`,
    body: `Summary ${id}`,
    status,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  };
}

describe('Wave 64 Web UI hardening', () => {
  const createdAudios: Array<{
    src: string;
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    onplaying: (() => void) | null;
    onended: (() => void) | null;
    onerror: (() => void) | null;
    onpause: (() => void) | null;
    onplay: (() => void) | null;
  }> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    createdAudios.length = 0;
    audioPlaybackCoordinator.reset();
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

    const cache = new HostLocalCache('wave64-acct-a');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      lang: 'en',
      cache,
      hostId: cache.hostId,
      activeAccount: makeAccount('acct-a', 'https://host-a.example'),
      sessionGeneration: 1,
      hostSettings: { notifications: { isEnabled: true } },
      notifications: [],
      unreadNotificationIds: [],
      unreadNotificationCount: 0,
      activityInbox: [],
      activityInboxUnreadCount: 0,
    } as never);
    useRosterStore.setState({
      agents: [{ id: 'bot-a', name: 'Alpha', isGroup: false } as never],
      selectedAgentId: 'bot-a',
      loadAgents: vi.fn().mockResolvedValue(undefined),
      selectAgent: vi.fn(),
    } as never);
    useUiStore.setState({
      route: 'workspace',
      templatesOpen: false,
      pendingTemplateImport: null,
      toasts: [],
    } as never);
  });

  afterEach(() => {
    stopActiveVoiceReplay();
    useTtsStore.getState().stop();
    audioPlaybackCoordinator.reset();
    vi.unstubAllGlobals();
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. P1 #3 & P2 #3: Audio playback reset on account switch, onError cleanup, and loadActivityInbox guards', () => {
    it('stops TTS, voice replay, and audioPlaybackCoordinator playback on resetWorkspaceForAccountSwitch', async () => {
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

      vi.spyOn(api, 'createSpeechStream').mockResolvedValue({
        streamUrl: '/local/tts/stream?id=tts-1',
      } as never);
      vi.spyOn(api, 'createVoiceReplayStream').mockResolvedValue({
        streamUrl: '/local/voice/replay?id=vr-1',
      } as never);

      // 1) Start TTS read-aloud
      await act(async () => {
        await useTtsStore.getState().startReadAloud('bot-a', 'entry-1', 'Hello from Account A');
      });
      expect(useTtsStore.getState().status).toBe('playing');
      const ttsAudio = createdAudios[0]!;
      expect(ttsAudio).toBeDefined();

      // 2) Start voice turn replay
      const replayUpdates: string[] = [];
      await act(async () => {
        await toggleVoiceTurnReplay({
          turnKey: 'turn-acct-a',
          agentId: 'bot-a',
          speaker: 'assistant',
          text: 'Account A replay turn',
          onUpdate: (u) => replayUpdates.push(u.state),
        });
      });
      expect(getActiveVoiceReplayKey()).toBe('turn-acct-a');
      expect(replayUpdates).toContain('playing');
      const replayAudio = createdAudios[1]!;
      expect(replayAudio).toBeDefined();

      // 3) Start an AudioWaveformBubble memo and unmount it so it plays detached in the background
      audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
      audioPlaybackCoordinator.updatePlaylist('bot-a', [
        { id: 'memo-a', agentId: 'bot-a', src: '/audio/memo-a.mp3', sortOrder: 1 },
      ]);
      const bubble = render(
        <AudioWaveformBubble
          playbackId="memo-a"
          agentId="bot-a"
          src="/audio/memo-a.mp3"
          name="memo-a.mp3"
          voiceMemo
          sortOrder={1}
          lang="en"
        />,
      );
      fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
      await waitFor(() => {
        expect(playSpy).toHaveBeenCalledTimes(1);
        expect(audioPlaybackCoordinator.getActiveId()).toBe('memo-a');
      });
      // Unmount while playing -> detached session remains active
      bubble.unmount();
      expect(audioPlaybackCoordinator.getActiveId()).toBe('memo-a');
      expect(audioPlaybackCoordinator.getSessionSnapshot('memo-a').playing).toBe(true);

      // Switch account / logout workspace reset
      const nextCache = new HostLocalCache('wave64-acct-b');
      useSessionStore.setState({
        cache: nextCache,
        hostId: nextCache.hostId,
        activeAccount: makeAccount('acct-b', 'https://host-b.example'),
      });
      act(() => {
        resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });
      });

      // TTS stopped
      expect(useTtsStore.getState().status).toBe('idle');
      expect(useTtsStore.getState().agentId).toBeNull();
      expect(ttsAudio.pause).toHaveBeenCalled();

      // Voice replay stopped
      expect(getActiveVoiceReplayKey()).toBeNull();
      expect(replayAudio.pause).toHaveBeenCalled();
      expect(replayUpdates[replayUpdates.length - 1]).toBe('idle');

      // Coordinator playback & session-scoped state stopped and cleared
      expect(pauseSpy).toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
      expect(audioPlaybackCoordinator.getLastInteractedId()).toBeNull();
      expect(audioPlaybackCoordinator.getAutoAdvanceEnabled()).toBe(false);
      expect(audioPlaybackCoordinator.getSessionSnapshot('memo-a').playing).toBe(false);
      expect(document.querySelector('audio[data-rokbot-audio-id="memo-a"]')).toBeNull();
    });

    it('cancels in-flight TTS and voice-replay requests across resetWorkspaceForAccountSwitch', async () => {
      const ttsDeferred = deferred<{ streamUrl: string }>();
      const replayDeferred = deferred<{ streamUrl: string }>();
      vi.spyOn(api, 'createSpeechStream').mockReturnValue(ttsDeferred.promise as never);
      vi.spyOn(api, 'createVoiceReplayStream').mockReturnValue(replayDeferred.promise as never);

      const ttsPromise = useTtsStore.getState().startReadAloud('bot-a', 'entry-2', 'Pending TTS');
      const replayStates: string[] = [];
      const replayPromise = toggleVoiceTurnReplay({
        turnKey: 'pending-turn',
        agentId: 'bot-a',
        speaker: 'assistant',
        text: 'Pending replay',
        onUpdate: (u) => replayStates.push(u.state),
      });

      expect(useTtsStore.getState().status).toBe('loading');
      expect(getActiveVoiceReplayKey()).toBe('pending-turn');

      act(() => {
        resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });
      });

      expect(useTtsStore.getState().status).toBe('idle');
      expect(getActiveVoiceReplayKey()).toBeNull();

      await act(async () => {
        ttsDeferred.resolve({ streamUrl: '/local/tts/stream?id=late' });
        replayDeferred.resolve({ streamUrl: '/local/voice/replay?id=late' });
        await Promise.all([ttsPromise, replayPromise]);
      });

      // Neither late response creates or plays audio after account switch
      expect(createdAudios).toHaveLength(0);
      expect(useTtsStore.getState().status).toBe('idle');
      expect(getActiveVoiceReplayKey()).toBeNull();
      expect(replayStates[replayStates.length - 1]).toBe('idle');
    });

    it('deletes detached session and rebuilds order inside AudioPlaybackCoordinator.onError when mountedCount === 0', async () => {
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
        this: HTMLMediaElement,
      ) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
        this: HTMLMediaElement,
      ) {
        Object.defineProperty(this, 'paused', { value: true, configurable: true });
      });

      const view = render(
        <AudioWaveformBubble
          playbackId="detached-err-memo"
          agentId="bot-a"
          src="/audio/detached-err.mp3"
          name="detached-err.mp3"
          voiceMemo
          sortOrder={1}
          lang="en"
        />,
      );

      fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
      await waitFor(() => {
        expect(audioPlaybackCoordinator.getActiveId()).toBe('detached-err-memo');
      });

      const audioEl = document.querySelector(
        'audio[data-rokbot-audio-id="detached-err-memo"]',
      ) as HTMLAudioElement;
      expect(audioEl).toBeTruthy();

      // Unmount while playing so mountedCount === 0, keeping detached audio alive
      view.unmount();
      expect(audioPlaybackCoordinator.getSessionSnapshot('detached-err-memo').playing).toBe(true);

      // Fire media error on detached audio element
      act(() => {
        audioEl.dispatchEvent(new Event('error'));
      });

      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
      expect(document.querySelector('audio[data-rokbot-audio-id="detached-err-memo"]')).toBeNull();

      // Internal sessions map and order must have purged the detached errored session
      const internal = audioPlaybackCoordinator as unknown as {
        sessions: Map<string, unknown>;
        order: string[];
      };
      expect(internal.sessions.has('detached-err-memo')).toBe(false);
      expect(internal.order).not.toContain('detached-err-memo');
    });

    it('discards stale or logged-out loadActivityInbox responses when sessionGeneration or activeAccount changes in flight', async () => {
      const d1 = deferred<ActivityInboxItem[]>();
      const d2 = deferred<ActivityInboxItem[]>();
      const d3 = deferred<ActivityInboxItem[]>();
      const inboxSpy = vi
        .spyOn(api, 'getActivityInbox')
        .mockReturnValueOnce(d1.promise)
        .mockReturnValueOnce(d2.promise)
        .mockReturnValueOnce(d3.promise);

      // Case A: account switch (sessionGeneration + activeAccount change) mid-flight
      const p1 = useSessionStore.getState().loadActivityInbox();
      expect(inboxSpy).toHaveBeenCalledTimes(1);

      const nextCache = new HostLocalCache('wave64-acct-b');
      useSessionStore.setState({
        cache: nextCache,
        hostId: nextCache.hostId,
        activeAccount: makeAccount('acct-b', 'https://host-b.example'),
      });
      resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });

      await act(async () => {
        d1.resolve([makeActivityItem('stale-a', 'unread')]);
        await p1;
      });
      expect(useSessionStore.getState().activityInbox).toEqual([]);
      expect(useSessionStore.getState().activityInboxUnreadCount).toBe(0);

      // Case B: logout (authenticated -> false) mid-flight
      const p2 = useSessionStore.getState().loadActivityInbox();
      expect(inboxSpy).toHaveBeenCalledTimes(2);
      useSessionStore.setState({ authenticated: false, activeAccount: null });
      await act(async () => {
        d2.resolve([makeActivityItem('stale-logout', 'unread')]);
        await p2;
      });
      expect(useSessionStore.getState().activityInbox).toEqual([]);
      expect(useSessionStore.getState().activityInboxUnreadCount).toBe(0);

      // Case C: valid active session writes normally
      useSessionStore.setState({
        authenticated: true,
        activeAccount: makeAccount('acct-b', 'https://host-b.example'),
      });
      const p3 = useSessionStore.getState().loadActivityInbox();
      await act(async () => {
        d3.resolve([
          makeActivityItem('fresh-1', 'unread'),
          makeActivityItem('fresh-2', 'read'),
        ]);
        await p3;
      });
      expect(useSessionStore.getState().activityInbox.map((x) => x.id)).toEqual([
        'fresh-1',
        'fresh-2',
      ]);
      expect(useSessionStore.getState().activityInboxUnreadCount).toBe(1);
    });
  });

  describe('2. P2 #1: TemplatesModal validates exportAgentId against current agents', () => {
    it('clears stale exportAgentId when switching accounts or when agents change', async () => {
      vi.spyOn(api, 'listTemplates').mockResolvedValue({ ok: true, templates: [] });
      const exportSpy = vi.spyOn(api, 'exportTemplate').mockResolvedValue({
        ok: true,
        template: {
          id: 'tpl-1',
          name: 'Exported',
          title: 'Exported',
          description: 'Exported template',
          skills: [],
          connectors: [],
          automations: [],
          public: false,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      });

      // Open on Account A -> selects bot-a
      useUiStore.setState({ templatesOpen: true });
      const view = render(<TemplatesModal />);
      await waitFor(() => {
        expect(screen.getByTestId('template-export-agent-select')).toHaveTextContent('Alpha');
      });

      // Close modal, switch to Account B with only bot-b, and reopen
      act(() => {
        useUiStore.setState({ templatesOpen: false });
        useRosterStore.setState({
          agents: [{ id: 'bot-b', name: 'Beta', isGroup: false } as never],
          selectedAgentId: 'bot-b',
        });
      });
      act(() => {
        useUiStore.setState({ templatesOpen: true });
      });

      await waitFor(() => {
        expect(screen.getByTestId('template-export-agent-select')).toHaveTextContent('Beta');
      });

      fireEvent.click(screen.getByTestId('template-export-submit-btn'));
      await waitFor(() => {
        expect(exportSpy).toHaveBeenCalledWith({ agentId: 'bot-b' });
      });

      // Also validates live while modal stays open when agents change to a different list or empty
      act(() => {
        useRosterStore.setState({
          agents: [{ id: 'bot-c', name: 'Gamma', isGroup: false } as never],
          selectedAgentId: null,
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId('template-export-agent-select')).toHaveTextContent('Gamma');
      });

      act(() => {
        useRosterStore.setState({
          agents: [],
          selectedAgentId: 'stale-ghost',
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId('template-export-submit-btn')).toBeDisabled();
      });

      view.unmount();
    });
  });
});
