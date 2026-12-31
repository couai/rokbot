import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelRoutingConfig, TolerantTranscriptEntry } from '@rokbot/protocol';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import {
  AccountSettingsPanel,
  ModelsSettingsPanel,
} from '@/components/settings/SettingsPanelsA';
import {
  ComputersSettingsPanel,
  MigrateSettingsPanel,
  NativeComputerControlSettingsPanel,
  ProactiveSettingsPanel,
  SuggestionsSettingsPanel,
  UpdatesAboutSettingsPanel,
} from '@/components/settings/SettingsPanelsB';
import { Sidebar } from '@/components/workspace/Sidebar';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { BrowserTransport } from '@/transport/browser-transport';
import { DesktopTransport } from '@/transport/desktop-transport';
import { DESKTOP_BRIDGE_VERSION, type RokBotDesktopBridge } from '@/transport/desktop-bridge';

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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Wave 45 Web UI security & race hardening', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChatRuntime();
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      openingWindowByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      hostVersion: '0.3.11',
      modelSummary: null,
      activeAccount: {
        id: 'acc-1',
        label: 'Admin',
        gatewayUrl: 'https://host.rokbot.example',
        deviceId: 'dev-1',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      accounts: [
        {
          id: 'acc-1',
          label: 'Admin',
          gatewayUrl: 'https://host.rokbot.example',
          deviceId: 'dev-1',
          pairedAt: 1,
          user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        },
      ],
      profile: { displayName: 'Admin', avatarDataUrl: null },
    });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: null,
      listArrangement: 'lastMessage',
      sidebarFilter: '',
    });
    useSessionStore.setState((s) => ({
      hostSettings: { ...s.hostSettings, pinnedAgentIds: [] },
    }));
    useUiStore.setState({
      toasts: [],
      appUpdateNotice: null,
      updatesRevision: 0,
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('1. Unsanitized external & attachment URLs', () => {
    it('BrowserTransport.assetUrl rejects protocol-relative paths and unsafe schemes/data MIME types', () => {
      const transport = new BrowserTransport(fetch, {
        getPageOrigin: () => 'https://host.rokbot.example',
      });

      expect(transport.assetUrl('//evil.example/payload.js')).toBe('');
      expect(transport.assetUrl('  ///evil.example/a.png')).toBe('');
      expect(transport.assetUrl('/\\evil.example/a.png')).toBe('');
      expect(transport.assetUrl('javascript:alert(1)')).toBe('');
      expect(transport.assetUrl('java\nscript:alert(1)')).toBe('');
      expect(transport.assetUrl('vbscript:msgbox(1)')).toBe('');
      expect(transport.assetUrl('file:///etc/passwd')).toBe('');
      expect(transport.assetUrl('data:text/html,<script>alert(1)</script>')).toBe('');
      expect(transport.assetUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe('');
      expect(transport.assetUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe('');
      expect(transport.assetUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe('');
      expect(transport.assetUrl('data:,plain')).toBe('');

      // Valid URLs and safe relative/media URLs are preserved
      expect(transport.assetUrl('https://cdn.example/img.png')).toBe('https://cdn.example/img.png');
      expect(transport.assetUrl('blob:https://host.rokbot.example/uuid-1')).toBe(
        'blob:https://host.rokbot.example/uuid-1',
      );
      expect(transport.assetUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
        'data:image/png;base64,iVBORw0KGgo=',
      );
      expect(transport.assetUrl('/local/attachments/stream?id=1')).toBe(
        '/local/attachments/stream?id=1',
      );
      expect(transport.assetUrl('avatars/bot.png')).toBe('/avatars/bot.png');
    });

    it('DesktopTransport.assetUrl blocks unsafe paths before calling bridge and sanitizes bridge output', () => {
      const bridgeAssetSpy = vi.fn((p: string) => {
        if (p === '/poisoned') return '//evil.example/redirect';
        return `rokbot-host://acc-1${p}`;
      });
      const bridge = {
        version: DESKTOP_BRIDGE_VERSION,
        host: {
          assetUrl: bridgeAssetSpy,
        },
      } as unknown as RokBotDesktopBridge;
      const transport = new DesktopTransport(bridge);

      expect(transport.assetUrl('//evil.example/a.png')).toBe('');
      expect(transport.assetUrl('javascript:alert(1)')).toBe('');
      expect(transport.assetUrl('data:text/html,<script>1</script>')).toBe('');
      expect(transport.assetUrl('data:image/svg+xml,<svg/>')).toBe('');
      expect(bridgeAssetSpy).not.toHaveBeenCalled();

      // Bridge returning unsafe protocol-relative URL is rejected
      expect(transport.assetUrl('/poisoned')).toBe('');
      expect(bridgeAssetSpy).toHaveBeenCalledWith('/poisoned');

      // Valid paths and rokbot-* schemes work
      expect(transport.assetUrl('/avatars/bot-1')).toBe('rokbot-host://acc-1/avatars/bot-1');
      expect(transport.assetUrl('rokbot-host://acc-1/avatars/bot-1')).toBe(
        'rokbot-host://acc-1/avatars/bot-1',
      );
      expect(transport.assetUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
        'data:image/png;base64,iVBORw0KGgo=',
      );
    });

    it('ModelsSettingsPanel sanitizes adminPortalUrl via getSafeHttpUrl and AccountSettingsPanel syncs addHostUrl', async () => {
      vi.spyOn(api, 'getModelConfig').mockResolvedValue({
        ok: true,
        configured: true,
        needsModel: false,
        reload: {} as never,
        canConfigureModel: true,
        config: { providers: [], profiles: [], defaultRoute: null } as unknown as ModelRoutingConfig,
      });

      // Unsafe gatewayUrl must not produce an executable href on ModelsSettingsPanel
      useSessionStore.setState({
        activeAccount: {
          id: 'acc-bad',
          label: 'Admin',
          gatewayUrl: 'javascript:alert(1)',
          deviceId: 'dev-1',
          pairedAt: 1,
          user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        },
      });
      const { unmount } = render(<ModelsSettingsPanel />);
      await waitFor(() => {
        expect(screen.getByTestId('models-host-admin-note')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('models-host-admin-link')).not.toBeInTheDocument();
      unmount();

      // Valid https gatewayUrl renders sanitized /admin/ href
      useSessionStore.setState({
        activeAccount: {
          id: 'acc-good',
          label: 'Admin',
          gatewayUrl: 'https://good.rokbot.example/',
          deviceId: 'dev-1',
          pairedAt: 1,
          user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        },
      });
      render(<ModelsSettingsPanel />);
      const adminLink = await screen.findByTestId('models-host-admin-link');
      expect(adminLink).toHaveAttribute('href', 'https://good.rokbot.example/admin/');
      cleanup();

      // AccountSettingsPanel syncs cleanly when activeAccount.gatewayUrl updates
      render(<AccountSettingsPanel />);
      expect(screen.getByTestId('account-manage-btn')).toBeInTheDocument();
      act(() => {
        useSessionStore.setState({
          activeAccount: {
            id: 'acc-2',
            label: 'Admin 2',
            gatewayUrl: 'https://second.rokbot.example',
            deviceId: 'dev-2',
            pairedAt: 2,
            user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
          },
        });
      });
      expect(screen.getByTestId('settings-panel-account')).toBeInTheDocument();
    });

    it('TranscriptEntryCard handleDownloadFile validates fallback window.open URLs', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const assetSpy = vi.spyOn(api.transport, 'assetUrl').mockImplementation((p) => p);
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('force fallback'));

      const badEntry: TolerantTranscriptEntry = {
        id: 'e-bad-dl',
        kind: 'message',
        role: 'assistant',
        content: '',
        timestampMs: 1000,
        attachments: [
          {
            name: 'evil.bin',
            url: 'data:text/html,<script>alert(1)</script>',
            mimeType: 'application/octet-stream',
          },
        ],
      };

      const { unmount } = render(
        <TranscriptEntryCard
          agentId="bot-1"
          item={{ kind: 'entry', entry: badEntry }}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId('file-attachment-download'));
      await waitFor(() => {
        expect(useUiStore.getState().toasts.some((t) => t.tone === 'warning')).toBe(true);
      });
      expect(openSpy).not.toHaveBeenCalled();
      unmount();

      assetSpy.mockReturnValue('https://files.rokbot.example/archive.zip');
      const goodEntry: TolerantTranscriptEntry = {
        id: 'e-good-dl',
        kind: 'message',
        role: 'assistant',
        content: '',
        timestampMs: 1001,
        attachments: [
          {
            name: 'archive.zip',
            url: 'https://files.rokbot.example/archive.zip',
            mimeType: 'application/zip',
          },
        ],
      };
      render(
        <TranscriptEntryCard
          agentId="bot-1"
          item={{ kind: 'entry', entry: goodEntry }}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId('file-attachment-download'));
      await waitFor(() => {
        expect(openSpy).toHaveBeenCalledWith(
          'https://files.rokbot.example/archive.zip',
          '_blank',
          'noopener,noreferrer',
        );
      });
    });
  });

  describe('2. chat-store transcript races', () => {
    it('startFresh({ hardDelete: true }) discards buffered SSE deltas, clears optimistic/unread state, and blocks stale loadOlder/openChat commits', async () => {
      vi.useFakeTimers();
      const olderDeferred = createDeferred<{
        entries: TolerantTranscriptEntry[];
        nextBeforeSeq: number | null;
      }>();
      const openDeferred = createDeferred<{
        entries: TolerantTranscriptEntry[];
        nextBeforeSeq: number | null;
      }>();
      vi.spyOn(api, 'getAgentTranscriptWindow').mockReturnValue(olderDeferred.promise as never);
      vi.spyOn(api, 'openAgentWindowed').mockReturnValue(openDeferred.promise as never);
      vi.spyOn(api, 'startFreshConversation').mockResolvedValue({ ok: true } as never);

      useChatStore.setState({
        entriesByAgent: {
          'bot-1': [{ id: 'old-1', kind: 'message', role: 'user', content: 'old', timestampMs: 100 }],
        },
        nextBeforeSeqByAgent: { 'bot-1': 10 },
        optimisticByAgent: {
          'bot-1': [
            {
              clientNonce: 'n-1',
              agentId: 'bot-1',
              prompt: 'pending',
              attachmentNames: [],
              timestampMs: 110,
              status: 'sending',
            },
          ],
        },
        unreadDividerEntryIdByAgent: { 'bot-1': 'old-1' },
      });

      const chat = useChatStore.getState();
      const loadOlderPromise = chat.loadOlder('bot-1');
      const openChatPromise = chat.openChat('bot-1');

      // Buffer an SSE delta for bot-1 before hardDelete completes
      chat.queueStreamingEntry('bot-1', 'appended', {
        id: 'sse-stale',
        kind: 'message',
        role: 'assistant',
        content: 'stale stream',
        timestampMs: 120,
      });

      await chat.startFresh('bot-1', { hardDelete: true });

      // State is immediately cleared
      expect(useChatStore.getState().entriesByAgent['bot-1']).toEqual([]);
      expect(useChatStore.getState().nextBeforeSeqByAgent['bot-1']).toBeNull();
      expect(useChatStore.getState().optimisticByAgent['bot-1']).toEqual([]);
      expect(useChatStore.getState().unreadDividerEntryIdByAgent['bot-1']).toBeNull();

      // Advance pacer timer: discarded SSE delta must NOT reappear
      vi.advanceTimersByTime(600);
      expect(useChatStore.getState().entriesByAgent['bot-1']).toEqual([]);

      // Stale in-flight loadOlder & openChat resolve after hardDelete -> must NOT repopulate entries
      olderDeferred.resolve({
        entries: [{ id: 'ancient-1', kind: 'message', role: 'user', content: 'ancient', timestampMs: 50 }],
        nextBeforeSeq: 5,
      });
      openDeferred.resolve({
        entries: [{ id: 'old-1', kind: 'message', role: 'user', content: 'old', timestampMs: 100 }],
        nextBeforeSeq: 10,
      });
      await Promise.all([loadOlderPromise, openChatPromise]);

      expect(useChatStore.getState().entriesByAgent['bot-1']).toEqual([]);
      expect(useChatStore.getState().nextBeforeSeqByAgent['bot-1']).toBeNull();
      expect(useChatStore.getState().loadingOlderByAgent['bot-1']).toBe(false);
    });

    it('loadOlder ignores stale response after account switch', async () => {
      const olderDeferred = createDeferred<{
        entries: TolerantTranscriptEntry[];
        nextBeforeSeq: number | null;
      }>();
      vi.spyOn(api, 'getAgentTranscriptWindow').mockReturnValue(olderDeferred.promise as never);

      useChatStore.setState({
        entriesByAgent: {
          'bot-1': [{ id: 'cur-1', kind: 'message', role: 'user', content: 'cur', timestampMs: 100 }],
        },
        nextBeforeSeqByAgent: { 'bot-1': 5 },
      });

      const loadOlderPromise = useChatStore.getState().loadOlder('bot-1');

      // Simulate account switch clearing chat runtime + switching activeAccount
      resetChatRuntime();
      useSessionStore.setState({
        activeAccount: {
          id: 'acc-2',
          label: 'Other',
          gatewayUrl: 'https://other.rokbot.example',
          deviceId: 'dev-2',
          pairedAt: 2,
          user: { id: 'u2', username: 'user2', displayName: 'User 2', role: 'member' },
        },
      });
      useChatStore.setState({
        entriesByAgent: {},
        nextBeforeSeqByAgent: {},
        loadingOlderByAgent: {},
      });

      olderDeferred.resolve({
        entries: [{ id: 'acc1-old', kind: 'message', role: 'user', content: 'leaked', timestampMs: 10 }],
        nextBeforeSeq: 1,
      });
      await loadOlderPromise;

      expect(useChatStore.getState().entriesByAgent['bot-1']).toBeUndefined();
    });

    it('editMessage and regenerateMessage flush buffered deltas and bumpRemovedRev to prevent refreshTail resurrection', async () => {
      const refreshDeferred = createDeferred<{
        entries: TolerantTranscriptEntry[];
        nextBeforeSeq: number | null;
      }>();
      vi.spyOn(api, 'getAgentTranscriptWindow').mockReturnValue(refreshDeferred.promise as never);
      vi.spyOn(api, 'editMessage').mockResolvedValue({
        entry: { id: 'u-1', kind: 'message', role: 'user', content: 'edited', timestampMs: 100 },
        branchedIds: ['a-1'],
      } as never);
      vi.spyOn(api, 'regenerateMessage').mockResolvedValue({
        branchedIds: ['a-2'],
      } as never);

      useChatStore.setState({
        entriesByAgent: {
          'bot-1': [
            { id: 'u-1', kind: 'message', role: 'user', content: 'orig', timestampMs: 100 },
            { id: 'a-1', kind: 'message', role: 'assistant', content: 'old reply 1', timestampMs: 101 },
            { id: 'a-2', kind: 'message', role: 'assistant', content: 'old reply 2', timestampMs: 102 },
          ],
        },
      });

      // Start an in-flight refreshTail before edit/regenerate
      const refreshPromise = useChatStore.getState().refreshTail('bot-1');

      // Queue buffered delta for a-1 before editMessage resolves
      useChatStore.getState().queueStreamingEntry('bot-1', 'updated', {
        id: 'a-1',
        kind: 'message',
        role: 'assistant',
        content: 'streaming chunk',
        timestampMs: 101,
      });

      await useChatStore.getState().editMessage('bot-1', 'u-1', 'edited');
      expect(useChatStore.getState().entriesByAgent['bot-1']?.map((e) => e.id)).toEqual(['u-1', 'a-2']);

      await useChatStore.getState().regenerateMessage('bot-1', 'a-2');
      expect(useChatStore.getState().entriesByAgent['bot-1']?.map((e) => e.id)).toEqual(['u-1']);

      // In-flight refreshTail returns stale snapshot containing branchedIds a-1 & a-2 -> must stay removed
      refreshDeferred.resolve({
        entries: [
          { id: 'u-1', kind: 'message', role: 'user', content: 'orig', timestampMs: 100 },
          { id: 'a-1', kind: 'message', role: 'assistant', content: 'old reply 1', timestampMs: 101 },
          { id: 'a-2', kind: 'message', role: 'assistant', content: 'old reply 2', timestampMs: 102 },
        ],
        nextBeforeSeq: null,
      });
      await refreshPromise;

      const finalIds = useChatStore.getState().entriesByAgent['bot-1']?.map((e) => e.id);
      expect(finalIds).toEqual(['u-1']);
    });
  });

  describe('3. Polling cancellation & async useEffect unmount guards', () => {
    it('UpdatesAboutSettingsPanel aborts triggerSeamlessHostUpdate 45s polling loop on unmount', async () => {
      vi.useFakeTimers();
      vi.spyOn(api, 'getUpdatesConfig').mockResolvedValue({
        ok: true,
        canEdit: true,
        config: {
          enabled: true,
          upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
          track: 'stable',
          autoCheckEnabled: true,
          autoCheckIntervalMinutes: 30,
          autoPushEnabled: true,
          allowProxyDownload: true,
          platformUrls: {},
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        status: {
          platforms: {
            android: {},
            ios: {},
            mac: {},
            win: {},
            web: {},
          },
        } as never,
      });
      vi.spyOn(api, 'getUpdatesOverview').mockResolvedValue({
        host: {
          currentVersion: '0.3.11',
          latestVersion: '0.3.12',
          updateAvailable: true,
        },
        web: { currentVersion: '0.3.11', latestVersion: '0.3.11', updateAvailable: false },
        computers: [],
        status: {
          platforms: {
            android: {},
            ios: {},
            mac: {},
            win: {},
            web: {},
          },
        } as never,
      } as never);
      vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue(null as never);
      vi.spyOn(api, 'applyHostUpdate').mockResolvedValue({
        version: '0.3.12',
        restarting: true,
      } as never);
      const hostStatusSpy = vi.spyOn(api, 'getHostStatus').mockRejectedValue(new Error('restarting'));

      const { unmount } = render(<UpdatesAboutSettingsPanel />);

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const updateBtn = screen.getByTestId('admin-apply-host-update-btn');
      await act(async () => {
        fireEvent.click(updateBtn);
        await Promise.resolve();
      });

      // Unmount while the polling loop is sleeping/polling
      unmount();

      await act(async () => {
        vi.advanceTimersByTime(50_000);
        await Promise.resolve();
      });

      // Polling stopped immediately on unmount — never polled getHostStatus repeatedly and never toasted
      expect(hostStatusSpy).not.toHaveBeenCalled();
      expect(useUiStore.getState().toasts).toHaveLength(0);
    });

    it('Settings panels guard async useEffect loaders against unmount state mutations', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const dModelSummary = createDeferred<null>();
      const dSuggestions = createDeferred<Record<string, unknown>>();
      const dProactive = createDeferred<Record<string, unknown>>();
      const dComputers = createDeferred<{ available: boolean; computers: [] }>();
      const dMigrate = createDeferred<{ packages: []; tokens: [] }>();
      const dUpdatesCfg = createDeferred<Record<string, unknown>>();
      const dRuntimePrefs = createDeferred<Record<string, unknown>>();

      useSessionStore.setState({
        loadModelSummary: vi.fn(() => dModelSummary.promise as never),
      });
      vi.spyOn(api, 'getSuggestionsSettings').mockReturnValue(dSuggestions.promise as never);
      vi.spyOn(api, 'getProactiveSettings').mockReturnValue(dProactive.promise as never);
      vi.spyOn(api, 'getProactiveHistory').mockResolvedValue({ items: [] } as never);
      vi.spyOn(api, 'getComputers').mockReturnValue(dComputers.promise as never);
      vi.spyOn(api, 'getMigrateInfo').mockReturnValue(dMigrate.promise as never);
      vi.spyOn(api, 'getUpdatesConfig').mockReturnValue(dUpdatesCfg.promise as never);
      vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue(null as never);

      window.rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        app: {
          info: vi.fn().mockResolvedValue({ version: '0.3.11' }),
          getRuntimePreferences: vi.fn(() => dRuntimePrefs.promise as never),
          getOpenAtLogin: vi.fn().mockResolvedValue(false),
        },
        cua: {
          status: vi.fn(() => new Promise(() => undefined)),
          getEmergencyStopShortcut: vi.fn(() => new Promise(() => undefined)),
        },
      } as unknown as RokBotDesktopBridge;

      const panels = [
        render(<AccountSettingsPanel />),
        render(<ModelsSettingsPanel />),
        render(<SuggestionsSettingsPanel />),
        render(<ProactiveSettingsPanel />),
        render(<NativeComputerControlSettingsPanel />),
        render(<ComputersSettingsPanel />),
        render(<MigrateSettingsPanel />),
        render(<UpdatesAboutSettingsPanel />),
      ];
      panels.forEach((p) => p.unmount());

      await act(async () => {
        dRuntimePrefs.resolve({ spellCheckEnabled: false });
        dModelSummary.resolve(null);
        dSuggestions.resolve({ enabled: true, quickPhrases: [] });
        dProactive.resolve({ defaults: {}, bots: [] });
        dComputers.resolve({ available: true, computers: [] });
        dMigrate.resolve({ packages: [], tokens: [] });
        dUpdatesCfg.resolve({ canEdit: false, config: { upstreamBaseUrl: 'https://x' }, status: {} });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe('4. Sidebar long-press timer cleanup on unmount', () => {
    it('clears longPressTimerRef on unmount for both SidebarPinnedTile and SidebarAgentRow', () => {
      vi.useFakeTimers();
      const pinned = makeAgent('bot-pinned', 'Pinned Bot');
      const regular = makeAgent('bot-regular', 'Regular Bot');
      useRosterStore.setState({
        agents: [pinned, regular],
        selectedAgentId: null,
        listArrangement: 'official',
      });
      useSessionStore.setState((s) => ({
        hostSettings: { ...s.hostSettings, pinnedAgentIds: ['bot-pinned'] },
      }));

      const { unmount } = render(<Sidebar />);

      const pinnedTile = screen.getByTestId('sidebar-agent-bot-pinned');
      const regularRow = screen.getByTestId('sidebar-agent-bot-regular');
      const baseTimerCount = vi.getTimerCount();

      fireEvent.touchStart(pinnedTile, { touches: [{ clientX: 10, clientY: 20 }] });
      fireEvent.touchStart(regularRow, { touches: [{ clientX: 30, clientY: 40 }] });
      const afterTouchTimerCount = vi.getTimerCount();
      expect(afterTouchTimerCount).toBe(baseTimerCount + 2);

      // Unmount before 450ms long-press threshold
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
      unmount();

      expect(clearSpy).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBeLessThanOrEqual(afterTouchTimerCount - 2);
      act(() => {
        vi.advanceTimersByTime(1000);
      });

      // Context menu must NOT open after unmount
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
  });
});
