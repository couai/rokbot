import { describe, expect, it, vi, beforeEach } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BUILTIN_CHANGELOG, fetchRemoteChangelogRelease, filterChangelogForPlatform, filterBulletsForPlatform } from '@/lib/changelog';
import { ChangelogList } from '@/components/settings/ChangelogModal';
import { evaluateBotActivity } from '@/components/chat/BotActivityRow';
import { UpdatesAboutSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { UsageSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { isEntryRenderable, useChatStore } from '@/stores/chat-store';
import { api } from '@/transport';

describe('R77: platform-scoped changelog, streamingReplies default OFF, and admin remote updates', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('scopes Desktop changelog strictly to the current platform', () => {
    const winReleases = filterChangelogForPlatform(BUILTIN_CHANGELOG, 'win');
    const winText = winReleases.flatMap((r) => [...r.highlightsZh, ...r.highlightsEn]).join('\n');
    expect(winText).not.toMatch(/macOS/i);
    expect(winText).not.toMatch(/Android/i);
    expect(winText).not.toMatch(/Web 浏览器端/i);
    expect(winText).toMatch(/RBDELTA1/);

    const macReleases = filterChangelogForPlatform(BUILTIN_CHANGELOG, 'mac');
    const macText = macReleases.flatMap((r) => [...r.highlightsZh, ...r.highlightsEn]).join('\n');
    expect(macText).not.toMatch(/Windows/i);
    expect(macText).not.toMatch(/Android/i);
    expect(macText).toMatch(/macOS/);

    const filtered = filterBulletsForPlatform(
      ['通用体验优化', 'Android 修复附件预览', 'macOS 窗口栏优化', 'Windows 安装器修复'],
      'win',
    );
    expect(filtered).toEqual(['通用体验优化', 'Windows 安装器修复']);
  });

  it('keeps BotActivityRow visible while streaming when streamingRepliesEnabled is false', () => {
    const entries = [
      { id: 'm1', kind: 'message', role: 'assistant', content: 'partial...', isStreaming: true, timestampMs: 1 },
    ] as any;
    expect(
      evaluateBotActivity({ entries, isRunning: true, streamingRepliesEnabled: true }).active,
    ).toBe(false);
    expect(
      evaluateBotActivity({ entries, isRunning: true, streamingRepliesEnabled: false }).active,
    ).toBe(true);
    expect(useSessionStore.getState().hostSettings.streamingReplies).toBe(false);
  });

  it('shows Admin Remote Update Center only for admin and hides it for member', async () => {
    vi.spyOn(api, 'getHostStatus').mockResolvedValue({ hostVersion: '0.1.44-native' } as any);
    vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue(null);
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
        updatedAt: '',
      },
      status: {
        enabled: true,
        upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
        track: 'stable',
        lastSyncedAt: null,
        platforms: {} as any,
      },
    });
    vi.spyOn(api, 'getUpdatesOverview').mockResolvedValue({
      ok: true,
      canEdit: true,
      host: { currentVersion: '0.1.44', fullVersion: '0.1.44-native', latestVersion: '0.1.45', updateAvailable: true, releaseNotes: null, downloadUrl: null, publishedAt: null },
      web: { currentVersion: '0.1.44', latestVersion: '0.1.45', updateAvailable: true, releaseNotes: null, downloadUrl: null, publishedAt: null },
      computers: [
        {
          id: 'pc-1',
          label: 'Studio Mac',
          platform: 'darwin',
          normalizedPlatform: 'mac',
          online: true,
          connected: true,
          appVersion: '0.1.44',
          updateChannel: 'update',
          updateState: 'idle',
          updateProgress: 0,
          latestVersion: '0.1.45',
          updateAvailable: true,
          updateError: null,
          updateUpdatedAtMs: null,
        },
      ],
      config: {} as any,
      status: { enabled: true, upstreamBaseUrl: '', track: 'stable', lastSyncedAt: null, platforms: {} as any },
    });

    useSessionStore.setState({
      activeAccount: { id: 'acc-1', gatewayUrl: 'http://127.0.0.1:18990', username: 'u', role: 'admin' } as any,
    });
    const { unmount } = render(React.createElement(UpdatesAboutSettingsPanel));
    await waitFor(() => expect(screen.getByTestId('admin-remote-update-center')).toBeTruthy());
    expect((screen.getByTestId('admin-apply-host-update-btn') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('admin-apply-web-update-btn') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('admin-apply-computer-update-pc-1') as HTMLButtonElement).disabled).toBe(false);
    unmount();

    useSessionStore.setState({
      activeAccount: { id: 'acc-1', gatewayUrl: 'http://127.0.0.1:18990', username: 'u', role: 'member' } as any,
    });
    render(React.createElement(UpdatesAboutSettingsPanel));
    expect(screen.queryByTestId('admin-remote-update-center')).toBeNull();
  });

  it('disables and greys out Host, Web UI, and desktop update buttons whenever no newer update is available or an update is in progress', async () => {
    vi.spyOn(api, 'getHostStatus').mockResolvedValue({ hostVersion: '0.1.23-native' } as any);
    vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue(null);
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
        updatedAt: '',
      },
      status: {
        enabled: true,
        upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
        track: 'stable',
        lastSyncedAt: null,
        platforms: {} as any,
      },
    });
    vi.spyOn(api, 'getUpdatesOverview').mockResolvedValue({
      ok: true,
      canEdit: true,
      host: { currentVersion: '0.1.23', fullVersion: '0.1.23-native', latestVersion: '0.1.23', updateAvailable: false, releaseNotes: null, downloadUrl: null, publishedAt: null },
      web: { currentVersion: '0.1.30', latestVersion: '0.1.30', updateAvailable: false, releaseNotes: null, downloadUrl: null, publishedAt: null },
      computers: [
        {
          id: 'pc-up-to-date',
          label: 'Already Current',
          platform: 'win32',
          normalizedPlatform: 'win',
          online: true,
          connected: true,
          appVersion: '0.1.30',
          updateChannel: 'update',
          updateState: 'up_to_date',
          updateProgress: 0,
          latestVersion: '0.1.30',
          updateAvailable: false,
          updateError: null,
          updateUpdatedAtMs: null,
        },
        {
          id: 'pc-available',
          label: 'Gary-Thinkbook',
          platform: 'win32',
          normalizedPlatform: 'win',
          online: true,
          connected: true,
          appVersion: '0.1.28',
          updateChannel: 'update',
          updateState: 'available',
          updateProgress: 0,
          latestVersion: '0.1.30',
          updateAvailable: true,
          updateError: null,
          updateUpdatedAtMs: null,
        },
        {
          id: 'pc-downloading',
          label: 'Linux Box',
          platform: 'linux',
          normalizedPlatform: 'linux',
          online: true,
          connected: true,
          appVersion: '0.1.25',
          updateChannel: 'update',
          updateState: 'downloading',
          updateProgress: 42,
          latestVersion: '0.1.30',
          updateAvailable: true,
          updateError: null,
          updateUpdatedAtMs: null,
        },
      ],
      config: {} as any,
      status: { enabled: true, upstreamBaseUrl: '', track: 'stable', lastSyncedAt: null, platforms: {} as any },
    });

    const applyHostSpy = vi.spyOn(api, 'applyHostUpdate').mockResolvedValue({ ok: true, version: '0.1.23' } as any);
    const applyWebSpy = vi.spyOn(api, 'applyWebUpdate').mockResolvedValue({ ok: true, version: '0.1.30' } as any);
    const applyComputerSpy = vi.spyOn(api, 'applyComputerUpdate').mockResolvedValue({ ok: true } as any);

    useSessionStore.setState({
      activeAccount: { id: 'acc-1', gatewayUrl: 'http://127.0.0.1:18990', username: 'u', role: 'admin' } as any,
    });

    render(React.createElement(UpdatesAboutSettingsPanel));
    await waitFor(() => expect(screen.getByTestId('admin-remote-update-center')).toBeTruthy());

    const hostBtn = screen.getByTestId('admin-apply-host-update-btn') as HTMLButtonElement;
    const webBtn = screen.getByTestId('admin-apply-web-update-btn') as HTMLButtonElement;
    const upToDatePcBtn = screen.getByTestId('admin-apply-computer-update-pc-up-to-date') as HTMLButtonElement;
    const availablePcBtn = screen.getByTestId('admin-apply-computer-update-pc-available') as HTMLButtonElement;
    const downloadingPcBtn = screen.getByTestId('admin-apply-computer-update-pc-downloading') as HTMLButtonElement;

    expect(hostBtn.disabled).toBe(true);
    expect(hostBtn.className).toContain('cursor-not-allowed');
    expect(webBtn.disabled).toBe(true);
    expect(webBtn.className).toContain('cursor-not-allowed');
    expect(upToDatePcBtn.disabled).toBe(true);
    expect(upToDatePcBtn.className).toContain('cursor-not-allowed');
    expect(downloadingPcBtn.disabled).toBe(true);
    expect(downloadingPcBtn.className).toContain('cursor-not-allowed');

    expect(availablePcBtn.disabled).toBe(false);
    expect(availablePcBtn.className).toContain('cursor-pointer');

    fireEvent.click(hostBtn);
    fireEvent.click(webBtn);
    fireEvent.click(upToDatePcBtn);
    fireEvent.click(downloadingPcBtn);
    expect(applyHostSpy).not.toHaveBeenCalled();
    expect(applyWebSpy).not.toHaveBeenCalled();
    expect(applyComputerSpy).not.toHaveBeenCalled();
  });

  it('renders Usage Statistics filters with custom RokBotSelect and zero native <select> elements', async () => {
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      range: 'today',
      buckets: [],
      totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, requests: 0, failedRequests: 0, cancelledRequests: 0, costUsd: 0 },
      filterOptions: {
        models: [{ key: 'm1', label: 'GPT-5', requests: 1 }],
        providers: [{ key: 'p1', label: 'OpenAI', requests: 1 }],
        profiles: [],
        kinds: [],
        users: [],
        statuses: [],
      },
      breakdowns: { byModel: [], byProvider: [], byProfile: [], byAgent: [], byKind: [], byUser: [], byStatus: [] },
    } as any);
    const { container } = render(React.createElement(UsageSettingsPanel));
    await waitFor(() => expect(screen.getByTestId('usage-agent-filter')).toBeTruthy());
    expect(container.querySelectorAll('select').length).toBe(0);
    expect(container.querySelectorAll('input[type="date"]').length).toBe(0);
  });

  it('waits for target Host version during seamless restart polling and tolerates transient 502s', async () => {
    const getStatusSpy = vi
      .spyOn(api, 'getHostStatus')
      // Initial panel mount check
      .mockResolvedValueOnce({ hostVersion: '0.1.24-native' } as any)
      // Poll 1: old process still responding right before shutdown
      .mockResolvedValueOnce({ hostVersion: '0.1.24-native' } as any)
      // Poll 2: reverse proxy returns 502 while Host is restarting
      .mockRejectedValueOnce(new Error('Request failed (HTTP 502)'))
      // Poll 3: new Host v0.2.0 is up
      .mockResolvedValue({ hostVersion: '0.2.0-native' } as any);

    vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue(null);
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
        updatedAt: '',
      },
      status: {
        enabled: true,
        upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
        track: 'stable',
        lastSyncedAt: null,
        platforms: {} as any,
      },
    });
    vi.spyOn(api, 'getUpdatesOverview').mockResolvedValue({
      ok: true,
      canEdit: true,
      host: {
        currentVersion: '0.1.24',
        fullVersion: '0.1.24-native',
        latestVersion: '0.2.0',
        updateAvailable: true,
        releaseNotes: null,
        downloadUrl: null,
        publishedAt: null,
      },
      web: {
        currentVersion: '0.2.0',
        latestVersion: '0.2.0',
        updateAvailable: false,
        releaseNotes: null,
        downloadUrl: null,
        publishedAt: null,
      },
      computers: [],
      config: {} as any,
      status: { enabled: true, upstreamBaseUrl: '', track: 'stable', lastSyncedAt: null, platforms: {} as any },
    });
    vi.spyOn(api, 'applyHostUpdate').mockResolvedValue({
      ok: true,
      version: '0.2.0',
      previousVersion: '0.1.24',
      appliedAt: new Date().toISOString(),
      webUpdated: true,
      restarting: true,
      seamless: true,
    });

    useSessionStore.setState({
      activeAccount: { id: 'acc-1', gatewayUrl: 'http://127.0.0.1:18990', username: 'u', role: 'admin' } as any,
      hostVersion: '0.1.24-native',
    });

    render(React.createElement(UpdatesAboutSettingsPanel));
    await waitFor(() => expect(screen.getByTestId('admin-apply-host-update-btn')).toBeTruthy());

    fireEvent.click(screen.getByTestId('admin-apply-host-update-btn'));

    // Wait for all 3 polling ticks (stale -> 502 -> 0.2.0) to complete (~3.6s real timers)
    await waitFor(
      () => {
        expect(useSessionStore.getState().hostVersion).toBe('0.2.0-native');
      },
      { timeout: 8_000 },
    );
    expect(getStatusSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
  }, 12_000);

  it('guides manual upgrade for pre-v0.2.0 Linux clients without locking out upgraded v0.2.0+ or non-semver Linux clients', async () => {
    vi.spyOn(api, 'getHostStatus').mockResolvedValue({ hostVersion: '0.2.0-native' } as any);
    vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue(null);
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
        updatedAt: '',
      },
      status: {
        enabled: true,
        upstreamBaseUrl: 'https://updates.rokbot.cosfoc.com',
        track: 'stable',
        lastSyncedAt: null,
        platforms: {} as any,
      },
    });
    vi.spyOn(api, 'getUpdatesOverview').mockResolvedValue({
      ok: true,
      canEdit: true,
      host: { currentVersion: '0.2.0', fullVersion: '0.2.0-native', latestVersion: '0.2.0', updateAvailable: false, releaseNotes: null, downloadUrl: null, publishedAt: null },
      web: { currentVersion: '0.2.0', latestVersion: '0.2.0', updateAvailable: false, releaseNotes: null, downloadUrl: null, publishedAt: null },
      computers: [
        {
          id: 'pc-linux-legacy',
          label: '123',
          platform: 'linux',
          normalizedPlatform: 'linux',
          online: true,
          connected: true,
          appVersion: '0.1.25',
          updateChannel: 'update',
          updateState: 'available',
          updateProgress: 0,
          latestVersion: '0.2.0',
          updateAvailable: true,
          updateError: 'In-app auto-update is not implemented for platform: linux',
          updateUpdatedAtMs: null,
        },
        {
          id: 'pc-linux-legacy-no-avail',
          label: 'Legacy No Avail',
          platform: 'linux',
          normalizedPlatform: 'linux',
          online: true,
          connected: true,
          appVersion: '0.1.25',
          updateChannel: 'update',
          updateState: 'error',
          updateProgress: 0,
          latestVersion: null,
          updateAvailable: false,
          updateError: 'In-app auto-update is not implemented for platform: linux',
          updateUpdatedAtMs: null,
        },
        {
          id: 'pc-linux-modern-stale',
          label: 'Upgraded Linux With Stale Error',
          platform: 'linux',
          normalizedPlatform: 'linux',
          online: true,
          connected: true,
          appVersion: '0.2.0',
          updateChannel: 'update',
          updateState: 'available',
          updateProgress: 0,
          latestVersion: '0.2.1',
          updateAvailable: true,
          updateError: 'In-app auto-update is not implemented for platform: linux',
          updateUpdatedAtMs: null,
        },
        {
          id: 'pc-linux-dev',
          label: 'Dev Linux',
          platform: 'linux',
          normalizedPlatform: 'linux',
          online: true,
          connected: true,
          appVersion: 'dev',
          updateChannel: 'update',
          updateState: 'available',
          updateProgress: 0,
          latestVersion: '0.2.1',
          updateAvailable: true,
          updateError: null,
          updateUpdatedAtMs: null,
        },
      ],
      config: {} as any,
      status: { enabled: true, upstreamBaseUrl: '', track: 'stable', lastSyncedAt: null, platforms: {} as any },
    });
    const applyComputerSpy = vi.spyOn(api, 'applyComputerUpdate').mockResolvedValue({ ok: true } as any);

    useSessionStore.setState({
      activeAccount: { id: 'acc-1', gatewayUrl: 'http://127.0.0.1:18990', username: 'u', role: 'admin' } as any,
    });

    render(React.createElement(UpdatesAboutSettingsPanel));
    await waitFor(() => expect(screen.getByTestId('admin-computer-update-row-pc-linux-legacy')).toBeTruthy());

    const legacyRow = screen.getByTestId('admin-computer-update-row-pc-linux-legacy');
    const legacyBtn = screen.getByTestId('admin-apply-computer-update-pc-linux-legacy') as HTMLButtonElement;
    const legacyNoAvailRow = screen.getByTestId('admin-computer-update-row-pc-linux-legacy-no-avail');
    const modernStaleRow = screen.getByTestId('admin-computer-update-row-pc-linux-modern-stale');
    const modernStaleBtn = screen.getByTestId('admin-apply-computer-update-pc-linux-modern-stale') as HTMLButtonElement;
    const devBtn = screen.getByTestId('admin-apply-computer-update-pc-linux-dev') as HTMLButtonElement;

    expect(legacyBtn.disabled).toBe(true);
    expect(legacyRow.textContent).not.toContain('In-app auto-update is not implemented for platform: linux');
    expect(legacyRow.textContent).toMatch(/手动升级|Manually upgrade/);

    // Even when pcCanUpdate is false, pre-v0.2.0 legacy error shows the localized manual hint instead of raw English.
    expect(legacyNoAvailRow.textContent).not.toContain('In-app auto-update is not implemented for platform: linux');
    expect(legacyNoAvailRow.textContent).toMatch(/手动升级|Manually upgrade/);

    // Upgraded v0.2.0 Linux client with a stale legacy error remains updatable and hides the stale error string.
    expect(modernStaleBtn.disabled).toBe(false);
    expect(modernStaleBtn.textContent).toMatch(/更新并重启|Update & Restart/);
    expect(modernStaleRow.textContent).not.toContain('In-app auto-update is not implemented for platform: linux');

    // Non-semver version string ("dev") without a legacy error is not misclassified as < 0.2.0.
    expect(devBtn.disabled).toBe(false);

    fireEvent.click(legacyBtn);
    expect(applyComputerSpy).not.toHaveBeenCalled();

    fireEvent.click(modernStaleBtn);
    await waitFor(() =>
      expect(applyComputerSpy).toHaveBeenCalledWith('pc-linux-modern-stale', {
        targetVersion: '0.2.1',
        autoRestart: true,
      }),
    );
  });

  it('fetches bilingual remote changelog and renders matching language in ChangelogList', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          updatedAt: '2026-12-27T12:00:00.000Z',
          web: {
            versionName: '9.9.9',
            releaseNotes: 'English remote highlight',
            releaseNotesZh: '中文远端更新亮点',
            releaseNotesEn: 'English remote highlight',
            releaseNotesByLocale: {
              'zh-CN': '中文远端更新亮点',
              en: 'English remote highlight',
              ja: '日本語のリモート更新',
            },
            publishedAt: '2026-12-27T12:00:00.000Z',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const remote = await fetchRemoteChangelogRelease('https://updates.example.com', 'web');
    expect(remote?.version).toBe('9.9.9');
    expect(remote?.highlightsZh).toEqual(['中文远端更新亮点']);
    expect(remote?.highlightsEn).toEqual(['English remote highlight']);
    expect(remote?.highlightsByLocale?.ja).toEqual(['日本語のリモート更新']);

    useSessionStore.setState({ lang: 'zh-CN' });
    const { unmount } = render(
      React.createElement(ChangelogList, {
        platform: 'web',
        latestRemoteVersion: '9.9.9',
        latestRemoteNotes: 'English remote highlight',
        latestRemoteNotesZh: '中文远端更新亮点',
        latestRemoteNotesEn: 'English remote highlight',
        latestRemoteNotesByLocale: { 'zh-CN': '中文远端更新亮点', en: 'English remote highlight', ja: '日本語のリモート更新' },
      }),
    );
    expect(screen.getByTestId('changelog-entry-9.9.9').textContent).toContain('中文远端更新亮点');
    unmount();

    useSessionStore.setState({ lang: 'zh-TW' });
    const { unmount: unmountTw } = render(
      React.createElement(ChangelogList, {
        platform: 'web',
        latestRemoteVersion: '9.9.9',
        latestRemoteNotes: 'English remote highlight',
        latestRemoteNotesZh: '中文远端更新亮点',
        latestRemoteNotesEn: 'English remote highlight',
      }),
    );
    expect(screen.getByTestId('changelog-entry-9.9.9').textContent).toContain('中文远端更新亮点');
    unmountTw();

    useSessionStore.setState({ lang: 'en' });
    render(
      React.createElement(ChangelogList, {
        platform: 'web',
        latestRemoteVersion: '9.9.9',
        latestRemoteNotes: 'English remote highlight',
        latestRemoteNotesZh: '中文远端更新亮点',
        latestRemoteNotesEn: 'English remote highlight',
      }),
    );
    expect(screen.getByTestId('changelog-entry-9.9.9').textContent).toContain('English remote highlight');
  });

  it('defaults uiStore.streamingReplies to false and ignores transient tool-progress/reasoning entries', () => {
    expect(useUiStore.getState().streamingReplies).toBe(false);
    expect(isEntryRenderable({ kind: 'tool-progress', id: 'p1', timestampMs: 1 } as any)).toBe(false);
    expect(isEntryRenderable({ kind: 'reasoning', id: 'r1', timestampMs: 1 } as any)).toBe(false);
    useChatStore.setState({ entriesByAgent: { main: [] } });
    useChatStore.getState().applyTranscriptSnapshot('main', [
      { kind: 'tool-progress', id: 'p1', timestampMs: 1 } as any,
      { kind: 'reasoning', id: 'r1', timestampMs: 2 } as any,
    ]);
    expect(useChatStore.getState().entriesByAgent.main).toEqual([]);
  });
});
