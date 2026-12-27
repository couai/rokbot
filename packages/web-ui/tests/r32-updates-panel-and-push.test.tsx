import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdatesAboutSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { api } from '@/transport';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

describe('Round 32: Host Update Backend Config & App Update Notice', () => {
  beforeEach(() => {
    useSessionStore.setState({
      lang: 'zh',
      hostVersion: '0.1.0',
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

  it('renders Host update config card, saves live config, syncs, and pushes alert', async () => {
    const getCfg = vi.spyOn(api, 'getUpdatesConfig').mockResolvedValue({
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
            versionName: '0.1.34',
            versionCode: 34,
            downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk',
            releaseNotes: 'RBDELTA1 support',
            deltaCount: 3,
            size: 17800000,
            publishedAt: new Date().toISOString(),
            lastPushedVersion: '0.1.34:34',
          },
          ios: {
            platform: 'ios',
            upstreamUrl: 'https://updates.rokbot.cosfoc.com/ios.json',
            fetchedAt: new Date().toISOString(),
            lastError: null,
            versionName: '0.1.34',
            versionCode: 34,
            downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-ios-latest.ipa',
            releaseNotes: 'Team 33R6USA42W signed',
            deltaCount: 1,
            size: 7900000,
            publishedAt: new Date().toISOString(),
            lastPushedVersion: '0.1.34:34',
          },
          mac: {
            platform: 'mac',
            upstreamUrl: 'https://updates.rokbot.cosfoc.com/mac.json',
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

    const putCfg = vi.spyOn(api, 'updateUpdatesConfig').mockImplementation(async (patch) => {
      const base = await getCfg.getMockImplementation?.();
      void base;
      return {
        ok: true,
        canEdit: true,
        config: {
          enabled: patch.enabled ?? true,
          upstreamBaseUrl: patch.upstreamBaseUrl ?? 'https://updates.rokbot.cosfoc.com',
          track: patch.track ?? 'stable',
          autoCheckEnabled: patch.autoCheckEnabled ?? true,
          autoCheckIntervalMinutes: patch.autoCheckIntervalMinutes ?? 30,
          autoPushEnabled: patch.autoPushEnabled ?? true,
          allowProxyDownload: patch.allowProxyDownload ?? true,
          platformUrls: patch.platformUrls ?? {},
          updatedAt: new Date().toISOString(),
        },
        status: (await getCfg.mock.results[0]!.value).status,
      };
    });

    const syncSpy = vi.spyOn(api, 'syncUpdates').mockResolvedValue({
      ok: true,
      notified: false,
      results: [
        {
          platform: 'android',
          ok: true,
          upstreamUrl: 'https://updates.rokbot.cosfoc.com/android.json',
          versionName: '0.1.34',
          versionCode: 34,
          isNewVersion: false,
          notified: false,
        },
      ],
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
            versionName: '0.1.34',
            versionCode: 34,
            downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk',
            releaseNotes: 'RBDELTA1 support',
            deltaCount: 3,
            size: 17800000,
            publishedAt: new Date().toISOString(),
            lastPushedVersion: '0.1.34:34',
          },
          ios: {
            platform: 'ios',
            upstreamUrl: 'https://updates.rokbot.cosfoc.com/ios.json',
            fetchedAt: new Date().toISOString(),
            lastError: null,
            versionName: '0.1.34',
            versionCode: 34,
            downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-ios-latest.ipa',
            releaseNotes: 'Team 33R6USA42W signed',
            deltaCount: 1,
            size: 7900000,
            publishedAt: new Date().toISOString(),
            lastPushedVersion: '0.1.34:34',
          },
          mac: {
            platform: 'mac',
            upstreamUrl: 'https://updates.rokbot.cosfoc.com/mac.json',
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

    const notifySpy = vi.spyOn(api, 'notifyUpdates').mockResolvedValue({
      ok: true,
      deliveredUsers: 2,
      platforms: ['android'],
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
            versionName: '0.1.34',
            versionCode: 34,
            downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk',
            releaseNotes: 'RBDELTA1 support',
            deltaCount: 3,
            size: 17800000,
            publishedAt: new Date().toISOString(),
            lastPushedVersion: '0.1.34:34',
          },
          ios: {
            platform: 'ios',
            upstreamUrl: 'https://updates.rokbot.cosfoc.com/ios.json',
            fetchedAt: new Date().toISOString(),
            lastError: null,
            versionName: '0.1.34',
            versionCode: 34,
            downloadUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-ios-latest.ipa',
            releaseNotes: 'Team 33R6USA42W signed',
            deltaCount: 1,
            size: 7900000,
            publishedAt: new Date().toISOString(),
            lastPushedVersion: '0.1.34:34',
          },
          mac: {
            platform: 'mac',
            upstreamUrl: 'https://updates.rokbot.cosfoc.com/mac.json',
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
    await waitFor(() => expect(screen.getByTestId('host-updates-status-android')).toBeTruthy());
    expect(screen.getByTestId('host-updates-status-android').textContent).toContain('0.1.34');
    expect(screen.getByTestId('host-updates-status-android').textContent).toContain('RBDELTA1');
    expect(screen.getByTestId('host-updates-status-ios').textContent).toContain('0.1.34');
    expect(screen.getByTestId('host-updates-status-ios').textContent).toContain('RBDELTA1');

    fireEvent.click(screen.getByTestId('host-updates-save-btn'));
    await waitFor(() => expect(putCfg).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('host-updates-sync-btn'));
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith({ notify: false }));

    fireEvent.click(screen.getByTestId('host-updates-notify-btn'));
    await waitFor(() => expect(notifySpy).toHaveBeenCalledWith({ platform: 'all', force: true, locale: expect.any(String) }));

    getCfg.mockRestore();
    putCfg.mockRestore();
    syncSpy.mockRestore();
    notifySpy.mockRestore();
  });
});
