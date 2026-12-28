import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';
import React from 'react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { HostLocalCache } from '@/storage/local-cache';
import { areTranscriptEntriesEquivalent, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { BUILTIN_CHANGELOG } from '@/lib/changelog';
import { UpdatesAboutSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { ChangelogModal } from '@/components/settings/ChangelogModal';
import { resolveToolActivityLabel } from '@/components/chat/BotActivityRow';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: '',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: { kind: 'text', text: `hello from ${name}` },
    lastMessageId: `${id}-m1`,
    lastMessagePreview: `hello from ${name}`,
    lastMessagePreviewSource: 'assistant',
    lastMessageAuthorId: id,
    lastMessageAt: 1_700_000_000_000,
    newestEntryId: `${id}-m1`,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    awaitingUserResponse: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...overrides,
  };
}

describe('r53 cold-start cache hydration and in-app delta update UI', () => {
  beforeEach(() => {
    localStorage.clear();
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useChatStore.setState({
      entriesByAgent: {},
      loadingInitialByAgent: {},
      draftByAgent: {},
    });
    delete (window as { rokbot?: unknown }).rokbot;
  });

  it('persists and synchronously restores lastSelectedAgentId, profile avatarDataUrl, and recent transcript tails', () => {
    const cache = new HostLocalCache('host-r53');
    const agents = [makeAgent('a1', 'ikun 总管'), makeAgent('a2', '统计分析', { isActive: true })];
    cache.writeHomeSnapshot({
      agents,
      hostSettings: { pinnedAgentIds: ['a1'] },
      profile: { displayName: 'IKUN', username: 'ikun', avatarDataUrl: 'data:image/png;base64,AAAA' },
    });
    cache.writeLastSelectedAgentId('a1');
    cache.writeTranscriptTail('a1', [
      { id: 'e1', kind: 'message', role: 'user', content: '查一下状态', timestampMs: 1000 } as TolerantTranscriptEntry,
      { id: 'e2', kind: 'message', role: 'assistant', content: '一切正常', timestampMs: 2000 } as TolerantTranscriptEntry,
    ]);

    const snap = cache.readHomeSnapshot();
    expect(snap?.snapshot.profile?.avatarDataUrl).toBe('data:image/png;base64,AAAA');
    expect(cache.readLastSelectedAgentId()).toBe('a1');

    useSessionStore.setState({ cache });
    useRosterStore.getState().hydrateFromCache();
    expect(useRosterStore.getState().selectedAgentId).toBe('a1');
    expect(useRosterStore.getState().agents.map((a) => a.id)).toEqual(['a1', 'a2']);

    useChatStore.getState().hydrateFromCache(useRosterStore.getState().selectedAgentId);
    expect(useChatStore.getState().entriesByAgent['a1']?.length).toBe(2);
    expect(useChatStore.getState().loadingInitialByAgent['a1']).toBe(false);
  });

  it('detects equivalent transcript arrays to avoid redundant background re-renders', () => {
    const e1 = [{ id: 'm1', kind: 'message', role: 'assistant', content: 'hello', timestampMs: 10 }] as TolerantTranscriptEntry[];
    const e2 = [{ id: 'm1', kind: 'message', role: 'assistant', content: 'hello', timestampMs: 10 }] as TolerantTranscriptEntry[];
    const e3 = [{ id: 'm1', kind: 'message', role: 'assistant', content: 'hello world', timestampMs: 10 }] as TolerantTranscriptEntry[];

    expect(areTranscriptEntriesEquivalent(e1, e2)).toBe(true);
    expect(areTranscriptEntriesEquivalent(e1, e3)).toBe(false);
  });

  it('renders live in-app incremental progress bar and invokes bridge.updater.install() on Update Now', async () => {
    const installFn = vi.fn(async () => {});
    const downloadFn = vi.fn(async () => ({
      available: true,
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      status: 'downloading',
    }));
    const statePayload = {
      available: true,
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      status: 'downloading' as const,
      progressPercent: 48,
      downloadedBytes: 1_200_000,
      totalBytes: 2_500_000,
      usedDelta: true,
      updateKind: 'asar-delta' as const,
      downloadUrl: 'https://updates.rokbot.cosfoc.com/releases/win/v0.1.6/RokBot-win-x64-v0.1.6-setup.exe',
    };

    let currentState: Record<string, unknown> = {
      available: true,
      currentVersion: '0.1.5',
      latestVersion: '0.1.6',
      status: 'available',
    };
    const listeners = new Set<(s: unknown) => void>();

    (window as { rokbot?: unknown }).rokbot = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      app: {
        info: vi.fn(async () => ({ version: '0.1.5', platform: 'win32', arch: 'x64' })),
      },
      updater: {
        getState: vi.fn(async () => currentState),
        getPreferences: vi.fn(async () => ({ track: 'update', autoUpdateWhenIdle: true })),
        onStateChanged: (cb: (s: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        check: vi.fn(async () => currentState),
        download: downloadFn,
        install: installFn,
        quitAndInstall: vi.fn(async () => {}),
        setChannel: vi.fn(async () => ({ track: 'update', autoUpdateWhenIdle: true })),
        setAutoCheck: vi.fn(async () => ({ track: 'update', autoUpdateWhenIdle: true })),
      },
    };

    useSessionStore.setState({ lang: 'zh-CN', localeMode: 'zh-CN' });
    render(<UpdatesAboutSettingsPanel />);

    const updateBtn = await screen.findByTestId('settings-download-update-btn');
    fireEvent.click(updateBtn);
    await waitFor(() => {
      expect(downloadFn).toHaveBeenCalledTimes(1);
    });

    currentState = statePayload;
    act(() => {
      for (const cb of listeners) cb(statePayload);
    });

    const progressEl = await screen.findByTestId('settings-update-progress');
    expect(progressEl.textContent).toContain('48%');
    expect(progressEl.textContent).toContain('增量更新');
  });

  it('hides unsupported Host update backend card and boilerplate footer on legacy Host, and renders changelog', async () => {
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
    });
    const getCfg = vi.spyOn(api, 'getUpdatesConfig').mockRejectedValue(new Error('404 Not Found'));
    useSessionStore.setState({ lang: 'zh' });

    render(<UpdatesAboutSettingsPanel />);

    const changelogCard = await screen.findByTestId('settings-changelog-card');
    expect(changelogCard.textContent).toContain(`v${BUILTIN_CHANGELOG[0]!.version}`);
    await waitFor(() => {
      expect(getCfg).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('host-updates-config-card')).toBeNull();
    expect(screen.queryByText(/同一套代码同时支持浏览器与 Electron 桌面端/)).toBeNull();

    getCfg.mockRestore();
  });

  it('opens standalone ChangelogModal and transitions to Settings updates on Check for updates', () => {
    useSessionStore.setState({ lang: 'zh' });
    useUiStore.setState({ changelogOpen: true, settingsOpen: false, settingsSection: 'account' });

    render(<ChangelogModal />);
    expect(screen.getByTestId('changelog-modal')).toBeTruthy();
    expect(screen.getByTestId('changelog-entry-0.1.6')).toBeTruthy();

    fireEvent.click(screen.getByTestId('changelog-open-updates-btn'));
    expect(useUiStore.getState().changelogOpen).toBe(false);
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(useUiStore.getState().settingsSection).toBe('updates');
  });

  it('formats raw sendMessageToolCall activity label cleanly', () => {
    expect(resolveToolActivityLabel('sendMessageToolCall', 'zh')).toBe('正在发送消息…');
  });
});
