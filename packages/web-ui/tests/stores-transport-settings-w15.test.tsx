import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, HostSseEnvelope, TolerantTranscriptEntry } from '@rokbot/protocol';
import { UpdatesAboutSettingsPanel, safeHttpUrl } from '@/components/settings/SettingsPanelsB';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import {
  getPendingRosterSyncCountForTests,
  startRealtimeSync,
  stopRealtimeSync,
} from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { BrowserTransport } from '@/transport/browser-transport';
import { DESKTOP_BRIDGE_VERSION, type HostConnectionState } from '@/transport/desktop-bridge';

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

function createOpenSseResponse(init?: RequestInit): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(':ping\n\n'));
      init?.signal?.addEventListener('abort', () => {
        try {
          controller.close();
        } catch {
          // ignore
        }
      });
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('w15 security, transport & SSE coordinator hardening', () => {
  afterEach(() => {
    stopRealtimeSync();
    cleanup();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  describe('1. safeHttpUrl & Update UI downloadUrl XSS rejection', () => {
    beforeEach(() => {
      useSessionStore.setState({
        lang: 'en',
        hostVersion: '0.3.11',
        activeAccount: {
          id: 'acc-admin',
          gatewayUrl: 'http://127.0.0.1:18990',
          deviceId: 'dev-1',
          label: 'Admin',
          pairedAt: 1,
          user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        },
      });
      useUiStore.setState({ updatesRevision: 0, appUpdateNotice: null });
    });

    it('safeHttpUrl allows only http: and https: URLs', () => {
      expect(safeHttpUrl('https://updates.rokbot.cosfoc.com/RokBot.dmg')).toBe(
        'https://updates.rokbot.cosfoc.com/RokBot.dmg',
      );
      expect(safeHttpUrl(' http://127.0.0.1:18990/app.apk ')).toBe('http://127.0.0.1:18990/app.apk');
      expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
      expect(safeHttpUrl('   JAVASCRIPT:alert(1)')).toBeNull();
      expect(safeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
      expect(safeHttpUrl('vbscript:msgbox(1)')).toBeNull();
      expect(safeHttpUrl('file:///etc/passwd')).toBeNull();
      expect(safeHttpUrl('/relative/path.dmg')).toBeNull();
      expect(safeHttpUrl('')).toBeNull();
      expect(safeHttpUrl(null)).toBeNull();
      expect(safeHttpUrl(undefined)).toBeNull();
    });

    it('rejects javascript:/data: in updateState.downloadUrl and hostStatus.platforms[plat].downloadUrl', async () => {
      window.rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        platform: 'darwin',
        bootSnapshot: {
          appVersion: '0.3.10',
          updateState: {
            available: true,
            currentVersion: '0.3.10',
            latestVersion: '0.3.11',
            status: 'error',
            error: 'Checksum mismatch',
            downloadUrl: 'javascript:alert(document.domain)',
          },
          preferences: {
            update: { track: 'stable', autoUpdateWhenIdle: true },
          },
        },
        app: {
          info: vi.fn().mockResolvedValue({ version: '0.3.10', platform: 'darwin' }),
          checkForUpdates: vi.fn(),
        },
        updater: {
          getState: vi.fn().mockResolvedValue({
            available: true,
            currentVersion: '0.3.10',
            latestVersion: '0.3.11',
            status: 'error',
            error: 'Checksum mismatch',
            downloadUrl: 'javascript:alert(document.domain)',
          }),
          getPreferences: vi.fn().mockResolvedValue({ track: 'stable', autoUpdateWhenIdle: true }),
          onStateChanged: vi.fn().mockReturnValue(() => undefined),
          check: vi.fn(),
          setChannel: vi.fn(),
          setAutoCheck: vi.fn(),
          download: vi.fn(),
          install: vi.fn(),
          quitAndInstall: vi.fn(),
        },
      } as never;

      vi.spyOn(api, 'getUpdatesConfig').mockResolvedValue({
        ok: true,
        canEdit: false,
        config: {
          enabled: true,
          upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
          track: 'stable',
          autoCheckEnabled: true,
          autoCheckIntervalMinutes: 30,
          autoPushEnabled: true,
          allowProxyDownload: true,
          platformUrls: {},
          updatedAt: new Date().toISOString(),
        },
        status: {
          enabled: true,
          upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
          track: 'stable',
          lastSyncedAt: new Date().toISOString(),
          platforms: {
            android: {
              platform: 'android',
              upstreamUrl: 'https://updates.rokbot.cosfoc.com/android.json',
              fetchedAt: new Date().toISOString(),
              lastError: null,
              versionName: '0.3.11',
              versionCode: 99,
              downloadUrl: 'javascript:alert(1)',
              releaseNotes: null,
              deltaCount: 0,
              size: null,
              publishedAt: null,
              lastPushedVersion: null,
            },
            ios: {
              platform: 'ios',
              upstreamUrl: 'https://updates.rokbot.cosfoc.com/ios.json',
              fetchedAt: new Date().toISOString(),
              lastError: null,
              versionName: '0.3.11',
              versionCode: 99,
              downloadUrl: 'data:text/html,<script>alert(1)</script>',
              releaseNotes: null,
              deltaCount: 0,
              size: null,
              publishedAt: null,
              lastPushedVersion: null,
            },
            mac: {
              platform: 'mac',
              upstreamUrl: 'https://updates.rokbot.cosfoc.com/mac.json',
              fetchedAt: new Date().toISOString(),
              lastError: null,
              versionName: '0.3.11',
              versionCode: null,
              downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot.dmg',
              releaseNotes: null,
              deltaCount: 0,
              size: null,
              publishedAt: null,
              lastPushedVersion: null,
            },
            win: {
              platform: 'win',
              upstreamUrl: 'https://updates.rokbot.cosfoc.com/win.json',
              fetchedAt: null,
              lastError: null,
              versionName: null,
              versionCode: null,
              downloadUrl: null,
              releaseNotes: null,
              deltaCount: 0,
              size: null,
              publishedAt: null,
              lastPushedVersion: null,
            },
            linux: {
              platform: 'linux',
              upstreamUrl: 'https://updates.rokbot.cosfoc.com/linux.json',
              fetchedAt: null,
              lastError: null,
              versionName: null,
              versionCode: null,
              downloadUrl: null,
              releaseNotes: null,
              deltaCount: 0,
              size: null,
              publishedAt: null,
              lastPushedVersion: null,
            },
            web: {
              platform: 'web',
              upstreamUrl: 'https://updates.rokbot.cosfoc.com/web.json',
              fetchedAt: null,
              lastError: null,
              versionName: null,
              versionCode: null,
              downloadUrl: null,
              releaseNotes: null,
              deltaCount: 0,
              size: null,
              publishedAt: null,
              lastPushedVersion: null,
            },
          },
        },
      });

      render(<UpdatesAboutSettingsPanel />);

      await waitFor(() => expect(screen.getByTestId('host-updates-status-android')).toBeInTheDocument());
      expect(screen.queryByText('Download manually')).not.toBeInTheDocument();

      const androidCard = screen.getByTestId('host-updates-status-android');
      const iosCard = screen.getByTestId('host-updates-status-ios');
      const macCard = screen.getByTestId('host-updates-status-mac');

      expect(androidCard.querySelector('a')).toBeNull();
      expect(iosCard.querySelector('a')).toBeNull();
      const macLink = macCard.querySelector('a');
      expect(macLink).not.toBeNull();
      expect(macLink?.getAttribute('href')).toBe('https://updates.rokbot.cosfoc.com/latest/RokBot.dmg');
    });

    it('rejects javascript:/data: in webUpdateAvailable.downloadUrl on web update error', async () => {
      vi.spyOn(api, 'getUpdatesConfig').mockRejectedValue(new Error('not supported'));
      vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue({
        versionName: '9.9.9',
        downloadUrl: 'javascript:alert(3)',
      });
      vi.spyOn(api, 'applyWebUpdate').mockRejectedValue(new Error('hot update failed'));

      render(<UpdatesAboutSettingsPanel />);

      await waitFor(() => expect(screen.getByTestId('settings-reload-web-update-btn')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('settings-reload-web-update-btn'));

      await waitFor(() => expect(screen.getByTestId('settings-web-update-error')).toBeInTheDocument());
      const errBox = screen.getByTestId('settings-web-update-error');
      expect(errBox.querySelector('a')).toBeNull();
      expect(screen.queryByText('Download bundle')).not.toBeInTheDocument();
    });
  });

  describe('2. BrowserTransport notifClient 401 forwarding & <5s visibility stability', () => {
    it('forwards HTTP 401/403 from notifClient.onError to handlers.onAuthError', async () => {
      const authErrors: number[] = [];
      const connections: HostConnectionState[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('/notifications/events')) {
          return new Response('Unauthorized', { status: 401 });
        }
        return createOpenSseResponse(init);
      };

      const transport = new BrowserTransport(fetchImpl);
      const unsub = transport.subscribeEvents({
        onEvent: () => undefined,
        onConnection: (s) => connections.push(s),
        onAuthError: (status) => authErrors.push(status),
      });

      await waitFor(() => {
        expect(authErrors).toEqual([401]);
      });
      expect(connections).toContainEqual({ stream: 'notifications', state: 'closed' });
      unsub();
    });

    it('does not tear down healthy notifClient or eventsClient on brief <5s visibility switches', async () => {
      vi.useFakeTimers();
      const calls: string[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        calls.push(String(input));
        return createOpenSseResponse(init);
      };

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });

      const transport = new BrowserTransport(fetchImpl);
      const unsub = transport.subscribeEvents({
        onEvent: () => undefined,
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(calls.filter((u) => u.includes('/notifications/events'))).toHaveLength(1);
      expect(calls.filter((u) => u.includes('/events') && !u.includes('/notifications/events'))).toHaveLength(1);

      // Brief 1.5s switch away and back
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1_500);

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(200);

      // Second brief 2s switch away and back
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(2_000);

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(200);

      // Healthy streams stayed open with zero teardowns
      expect(calls.filter((u) => u.includes('/notifications/events'))).toHaveLength(1);
      expect(calls.filter((u) => u.includes('/events') && !u.includes('/notifications/events'))).toHaveLength(1);

      unsub();
    });
  });

  describe('3. sse-coordinator reconnect cooldown & agent-deleted timer cleanup', () => {
    let emitConnection: ((status: HostConnectionState) => void) | null = null;
    let emitEvent: ((env: HostSseEnvelope) => void) | null = null;
    let loadAgentsSpy: ReturnType<typeof vi.fn>;
    let loadModelSummarySpy: ReturnType<typeof vi.fn>;
    let loadActivityInboxSpy: ReturnType<typeof vi.fn>;
    let refreshTailSpy: ReturnType<typeof vi.fn>;
    let retryAllSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      emitConnection = null;
      emitEvent = null;

      loadAgentsSpy = vi.fn().mockResolvedValue(undefined);
      loadModelSummarySpy = vi.fn().mockResolvedValue(null);
      loadActivityInboxSpy = vi.fn().mockResolvedValue([]);
      refreshTailSpy = vi.fn().mockResolvedValue(undefined);
      retryAllSpy = vi.fn().mockResolvedValue(undefined);

      vi.spyOn(api, 'getActiveIncomingCall').mockResolvedValue({ call: null });
      vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
        emitConnection = (status) => handlers.onConnection?.(status);
        emitEvent = (env) => handlers.onEvent(env);
        return () => {
          emitConnection = null;
          emitEvent = null;
        };
      });

      useSessionStore.setState({
        initialized: true,
        authenticated: true,
        hadSession: false,
        connectionState: 'closed',
        isInitialConnecting: false,
        hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
        loadModelSummary: loadModelSummarySpy,
        loadActivityInbox: loadActivityInboxSpy,
      });
      useRosterStore.setState({
        agents: [makeAgent('bot-1', 'Bot One')],
        selectedAgentId: 'bot-1',
        loadAgents: loadAgentsSpy,
      });
      useChatStore.setState({
        refreshTail: refreshTailSpy,
        queueStreamingEntry: vi.fn(),
        entriesByAgent: {},
      });
      useOutboxStore.setState({
        retryAllOnReconnect: retryAllSpy,
      });
    });

    it('throttles rapid wasClosed -> open recovery with 1500ms cooldown and coordinates with triggerResumeTailRefresh', () => {
      startRealtimeSync();

      // Initial connecting -> open must NOT trigger reconnect recovery
      emitConnection!({ stream: 'events', state: 'connecting' });
      emitConnection!({ stream: 'events', state: 'open' });
      expect(loadAgentsSpy).not.toHaveBeenCalled();
      expect(loadModelSummarySpy).not.toHaveBeenCalled();
      expect(loadActivityInboxSpy).not.toHaveBeenCalled();
      expect(refreshTailSpy).not.toHaveBeenCalled();
      expect(retryAllSpy).not.toHaveBeenCalled();

      // First disconnect -> open triggers recovery once
      emitConnection!({ stream: 'events', state: 'closed' });
      emitConnection!({ stream: 'events', state: 'open' });
      expect(loadAgentsSpy).toHaveBeenCalledTimes(1);
      expect(loadModelSummarySpy).toHaveBeenCalledTimes(1);
      expect(loadActivityInboxSpy).toHaveBeenCalledTimes(1);
      expect(refreshTailSpy).toHaveBeenCalledTimes(1);
      expect(retryAllSpy).toHaveBeenCalledTimes(1);

      // Second disconnect -> open within 1500ms is throttled, and window focus is also coalesced
      vi.advanceTimersByTime(400);
      emitConnection!({ stream: 'events', state: 'closed' });
      emitConnection!({ stream: 'events', state: 'open' });
      window.dispatchEvent(new Event('focus'));
      expect(loadAgentsSpy).toHaveBeenCalledTimes(1);
      expect(loadModelSummarySpy).toHaveBeenCalledTimes(1);
      expect(loadActivityInboxSpy).toHaveBeenCalledTimes(1);
      expect(refreshTailSpy).toHaveBeenCalledTimes(1);
      expect(retryAllSpy).toHaveBeenCalledTimes(1);

      // After cooldown expires (>= 1500ms), next disconnect -> open runs recovery again
      vi.advanceTimersByTime(1_200);
      emitConnection!({ stream: 'events', state: 'closed' });
      emitConnection!({ stream: 'events', state: 'open' });
      expect(loadAgentsSpy).toHaveBeenCalledTimes(2);
      expect(loadModelSummarySpy).toHaveBeenCalledTimes(2);
      expect(loadActivityInboxSpy).toHaveBeenCalledTimes(2);
      expect(refreshTailSpy).toHaveBeenCalledTimes(2);
      expect(retryAllSpy).toHaveBeenCalledTimes(2);
    });

    it('coalesces wasClosed -> open when preceded within 1500ms by triggerResumeTailRefresh (>=5s away)', () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'open' });

      // Go hidden for 6s then return visible (triggers triggerResumeTailRefresh)
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(6_000);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));

      expect(loadAgentsSpy).toHaveBeenCalledTimes(1);
      expect(refreshTailSpy).toHaveBeenCalledTimes(1);
      expect(retryAllSpy).toHaveBeenCalledTimes(1);

      // Immediate transport reconnect 50ms later must not duplicate recovery
      vi.advanceTimersByTime(50);
      emitConnection!({ stream: 'events', state: 'connecting' });
      emitConnection!({ stream: 'events', state: 'open' });
      expect(loadAgentsSpy).toHaveBeenCalledTimes(1);
      expect(loadModelSummarySpy).toHaveBeenCalledTimes(1);
      expect(loadActivityInboxSpy).toHaveBeenCalledTimes(1);
      expect(refreshTailSpy).toHaveBeenCalledTimes(1);
      expect(retryAllSpy).toHaveBeenCalledTimes(1);
    });

    it('clears pending rosterSyncTimers and pendingRosterSyncs on agent-deleted', () => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'open' });

      const upsertSpy = vi.spyOn(useRosterStore.getState(), 'upsertAgent');
      const removeSpy = vi.spyOn(useRosterStore.getState(), 'removeAgent');

      // Non-immediate transcript 'updated' schedules throttled roster sync timer (400ms)
      emitEvent!({
        channel: 'transcript',
        payload: {
          type: 'updated',
          agentId: 'bot-1',
          entry: {
            id: 'e-1',
            seq: 1,
            kind: 'send-message',
            timestampMs: Date.now(),
            message: { type: 'text', content: 'streaming chunk' },
          } as unknown as TolerantTranscriptEntry,
        },
      } as HostSseEnvelope);

      expect(getPendingRosterSyncCountForTests()).toBe(2);
      expect(upsertSpy).not.toHaveBeenCalled();

      // Delete the agent before the 400ms timer fires
      emitEvent!({
        channel: 'agent-deleted',
        payload: { id: 'bot-1' },
      } as HostSseEnvelope);

      expect(removeSpy).toHaveBeenCalledWith('bot-1');
      expect(getPendingRosterSyncCountForTests()).toBe(0);

      // Advancing past 400ms must not flush stale roster sync for deleted agent
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(upsertSpy).not.toHaveBeenCalled();
    });
  });
});
