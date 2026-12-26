import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoReviewSettingsPanel, ComputersSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { useSessionStore } from '@/stores/session-store';
import { api, DESKTOP_BRIDGE_VERSION } from '@/transport';

describe('Local tool permission SettingsPanelsB single-source & no duplicate RPC', () => {
  const originalDesktop = window.rokbotDesktop;

  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.setState({
      lang: 'zh-CN',
      hostId: 'h-perm',
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:8787',
        deviceId: 'dev-1',
        label: 'Admin',
        pairedAt: Date.now(),
        user: { id: 'u-1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: true },
        localToolPermission: 'always',
      },
    });
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    vi.spyOn(api, 'getHostSettings').mockResolvedValue({
      pinnedAgentIds: [],
      sidebarSections: [],
      notifications: { isEnabled: true },
      localToolPermission: 'always',
    });
  });

  afterEach(() => {
    window.rokbotDesktop = originalDesktop;
    vi.restoreAllMocks();
  });

  it('ComputersSettingsPanel displays actual desktop permission and writes via bridge without racing updateHostSettings', async () => {
    const getLocalToolPermission = vi.fn().mockResolvedValue('ask');
    const setLocalToolPermission = vi.fn().mockResolvedValue('never');
    const setHostSettingsSpy = vi.spyOn(api, 'setHostSettings').mockResolvedValue({
      localToolPermission: 'never',
    });

    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      codex: { status: vi.fn().mockResolvedValue({ available: false }) },
      exec: {
        getLocalToolPermission,
        setLocalToolPermission,
      },
    } as never;

    render(<ComputersSettingsPanel />);

    const selectTrigger = await screen.findByTestId('computers-local-tool-perm-select');
    await waitFor(() => {
      expect(selectTrigger.textContent).toContain('每次询问');
    });

    fireEvent.click(selectTrigger);
    const neverOption = await screen.findByRole('option', { name: '从不允许' });
    fireEvent.click(neverOption);

    await waitFor(() => {
      expect(setLocalToolPermission).toHaveBeenCalledTimes(1);
      expect(setLocalToolPermission).toHaveBeenCalledWith('never');
    });
    expect(setHostSettingsSpy).not.toHaveBeenCalled();
  });

  it('AutoReviewSettingsPanel updates global host setting without mutating per-machine desktop override', async () => {
    const setLocalToolPermission = vi.fn().mockResolvedValue('ask');
    const setHostSettingsSpy = vi.spyOn(api, 'setHostSettings').mockResolvedValue({
      localToolPermission: 'ask',
    });

    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      exec: {
        setLocalToolPermission,
        listStandingGrants: vi.fn().mockResolvedValue([]),
      },
    } as never;

    render(<AutoReviewSettingsPanel />);

    const triggers = screen.getAllByRole('button');
    const permTrigger = triggers.find((b) => b.textContent?.includes('始终允许'));
    expect(permTrigger).toBeTruthy();
    fireEvent.click(permTrigger!);
    const askOption = await screen.findByRole('option', { name: '每次询问' });
    fireEvent.click(askOption);

    await waitFor(() => {
      expect(setHostSettingsSpy).toHaveBeenCalledWith({ localToolPermission: 'ask' });
    });
    expect(setLocalToolPermission).not.toHaveBeenCalled();
  });
});
