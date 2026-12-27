import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageReportResponse } from '@rokbot/protocol';
import webPkg from '../package.json';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { UsageSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { UpdatesAboutSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { TokenCompositionBar } from '@/components/usage/UsageCharts';
import { WEB_UI_VERSION, isNewerSemver } from '@/lib/app-version';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('r74 image layout, web hot-update, member gating, and compact usage totals', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
    useSessionStore.setState({
      lang: 'zh',
      hostVersion: '0.1.8-native',
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Admin',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1,
      },
    });
    useUiStore.setState({
      settingsOpen: false,
      settingsSection: 'account',
      appUpdateNotice: null,
      usageFilterAgentId: null,
    });
  });

  it('prevents 2-column image attachments from clipping horizontally', () => {
    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        showAuthorHeader={false}
        onOpenToolDrawer={() => {}}
        item={{
          kind: 'entry',
          entry: {
            id: 'e-img-pair',
            kind: 'message',
            role: 'assistant',
            content: '',
            attachments: [
              { name: 'logo-1.png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', mimeType: 'image/png', width: 720, height: 720 },
              { name: 'logo-2.png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC', mimeType: 'image/png', width: 720, height: 720 },
            ],
            timestampMs: Date.now(),
          },
        }}
      />,
    );
    const grid = screen.getByTestId('after-bubble-images');
    expect(grid.className).toContain('grid-cols-2');
    expect(grid.className).toContain('max-w-full');
    const imgs = container.querySelectorAll('img');
    expect(imgs.length).toBe(2);
    imgs.forEach((img) => {
      expect(img.className).toContain('max-w-full');
      expect(img.className).not.toContain('sm:max-w-[360px]');
    });
    const buttons = grid.querySelectorAll('button');
    buttons.forEach((btn) => {
      expect(btn.className).toContain('max-w-[min(100%,300px)]');
      expect(btn.className).toContain('min-w-0');
    });
  });

  it('uses dynamic package.json version instead of hardcoded 0.1.9 and applies Web UI update for admin', async () => {
    expect(WEB_UI_VERSION).toBe(webPkg.version);
    expect(WEB_UI_VERSION).not.toBe('0.1.9');
    expect(isNewerSemver('9.9.9', WEB_UI_VERSION)).toBe(true);
    expect(isNewerSemver('1.5.0', WEB_UI_VERSION)).toBe(false);

    vi.spyOn(api, 'getUpdatesConfig').mockRejectedValue(new Error('404'));
    vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue({
      version: '9.9.9',
      versionName: '9.9.9',
      releaseNotes: 'Hot update test',
      downloadUrl: 'https://updates.rokbot.cosfoc.com/rokbot-web-v9.9.9.tar.gz',
    });
    const applySpy = vi.spyOn(api, 'applyWebUpdate').mockResolvedValue({
      ok: true,
      version: '9.9.9',
      previousVersion: WEB_UI_VERSION,
    });
    const reloadSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, reload: reloadSpy },
    });

    render(<UpdatesAboutSettingsPanel />);
    expect(screen.getByTestId('settings-version-line').textContent).toContain(`Web UI ${webPkg.version}`);
    expect(screen.getByTestId('settings-version-line').textContent).not.toContain('0.1.9');

    const updateBtn = await screen.findByTestId('settings-reload-web-update-btn');
    fireEvent.click(updateBtn);
    await waitFor(() => {
      expect(applySpy).toHaveBeenCalledTimes(1);
    });
  });

  it('hides admin-only tabs, Host Admin links, Host update backend, and global usage filters for members', async () => {
    const getCfgSpy = vi.spyOn(api, 'getUpdatesConfig');
    vi.spyOn(api, 'getUpdatesManifest').mockResolvedValue({
      version: '9.9.9',
      versionName: '9.9.9',
    });
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      ok: true,
      canViewAllUsers: false,
      scope: 'self',
      totals: { total: 335_309_284, input: 335_071_284, output: 238_000, requests: 2111 },
      options: { user: [{ key: 'u1', label: 'Admin', requests: 100 }] },
      dimensions: { model: [], provider: [], profile: [], kind: [], agent: [], user: [] },
      buckets: [],
      requests: { items: [], total: 0 },
    } as unknown as UsageReportResponse);

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-member',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-member',
        label: 'Member',
        user: { id: 'u2', username: 'bob', displayName: 'Bob', role: 'member' },
        pairedAt: 2,
      },
    });
    useUiStore.setState({ settingsOpen: true, settingsSection: 'account' });

    const { unmount } = render(<SettingsModal />);
    expect(screen.queryByTestId('settings-nav-models')).toBeNull();
    expect(screen.queryByTestId('settings-nav-autoreview')).toBeNull();
    expect(screen.queryByTestId('settings-nav-migrate')).toBeNull();
    expect(screen.queryByTestId('settings-nav-diagnostics')).toBeNull();
    expect(screen.queryByTestId('settings-nav-plugins')).toBeNull();
    expect(screen.queryByTestId('settings-nav-connectors')).toBeNull();
    expect(screen.queryByTestId('settings-nav-computer-control')).toBeNull();
    expect(screen.queryByTestId('settings-nav-computers')).toBeNull();
    expect(screen.queryByTestId('settings-open-host-admin-btn')).toBeNull();
    unmount();

    const { unmount: unmountUpdates } = render(<UpdatesAboutSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('settings-panel-about')).toBeInTheDocument());
    expect(getCfgSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('updates-open-host-admin-btn')).toBeNull();
    expect(screen.queryByTestId('host-updates-config-card')).toBeNull();
    unmountUpdates();

    render(<UsageSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('usage-total-tokens')).toHaveTextContent('3.35亿'));
    expect(screen.getByTestId('usage-total-tokens')).toHaveAttribute('title', '335,309,284');
    expect(screen.queryByTestId('usage-scope-all')).toBeNull();
    expect(screen.queryByText('全部用户')).toBeNull();
  });

  it('abbreviates TokenCompositionBar header total with exact title tooltip', () => {
    render(
      <TokenCompositionBar
        input={335_071_284}
        output={238_000}
        cached={294_000_000}
        reasoning={40_000}
        lang="zh"
      />,
    );
    const totalEl = screen.getByTestId('usage-composition-total');
    expect(totalEl).toHaveTextContent('3.35亿 tokens');
    expect(totalEl).toHaveAttribute('title', '335,309,284 tokens');
  });
});
