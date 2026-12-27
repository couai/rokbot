import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { ComputersSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Computers screenshot preview, per-computer execution permissions, and top-level Plugins/Connected Apps', () => {
  const originalDesktop = window.rokbotDesktop;

  beforeEach(() => {
    window.localStorage.clear();
    window.rokbotDesktop = undefined;
    useUiStore.setState({
      settingsOpen: false,
      settingsSection: 'account',
      connectorsOpen: false,
      connectorsTab: 'catalog',
      lightbox: null,
      toasts: [],
    });
    useSessionStore.setState({
      lang: 'zh-CN',
      hostId: 'h-comp-test',
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-admin',
        label: 'Admin',
        pairedAt: Date.now(),
        user: { id: 'u-1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: true },
        localToolPermission: 'ask',
        localToolPermissionByMachineId: {
          'mac-node-1': 'never',
        },
      },
    });
  });

  afterEach(() => {
    window.rokbotDesktop = originalDesktop;
    vi.restoreAllMocks();
  });

  it('captures and displays inline screenshot preview with lightbox zoom, and reports ok:false errors', async () => {
    vi.spyOn(api, 'getComputers').mockResolvedValue({
      available: true,
      computers: [
        {
          id: 'mac-node-1',
          label: 'Studio Mac',
          connected: true,
          platform: 'darwin',
          arch: 'arm64',
          cuaEnabled: true,
          cuaReady: true,
          capabilities: ['gui', 'exec'],
          localToolPermission: 'never',
        },
      ],
    });
    const cuaSpy = vi.spyOn(api, 'sendComputerCuaCommand').mockResolvedValueOnce({
      ok: true,
      action: 'cua_observe',
      screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      mimeType: 'image/png',
      width: 1280,
      height: 720,
      activeWindow: { appName: 'Finder', title: 'Downloads' },
    });

    render(<ComputersSettingsPanel />);

    const shotBtn = await screen.findByTestId('computer-screenshot-btn-mac-node-1');
    expect(shotBtn).toHaveTextContent('截屏');
    expect(screen.queryByRole('button', { name: '观测' })).toBeNull();

    fireEvent.click(shotBtn);

    await waitFor(() => {
      expect(cuaSpy).toHaveBeenCalledWith('mac-node-1', 'computer_observe', {
        format: 'jpeg',
        quality: 80,
      });
    });

    const preview = await screen.findByTestId('computer-screenshot-preview-mac-node-1');
    expect(preview).toHaveTextContent('1280×720');
    expect(preview).toHaveTextContent('Finder — Downloads');
    const img = preview.querySelector('img') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.src).toContain('data:image/png;base64,');

    fireEvent.click(img.closest('button')!);
    expect(useUiStore.getState().lightbox?.images[0]?.src).toBe(img.src);

    // HTTP 200 with ok:false must show an error toast rather than fake success
    cuaSpy.mockResolvedValueOnce({ ok: false, error: 'Screen recording denied' });
    fireEvent.click(shotBtn);
    await waitFor(() => {
      expect(useUiStore.getState().toasts.some((t) => t.message.includes('Screen recording denied') && t.tone === 'danger')).toBe(true);
    });
  });

  it('supports configuring execution permission per computer without overwriting global default', async () => {
    vi.spyOn(api, 'getComputers').mockResolvedValue({
      available: true,
      computers: [
        {
          id: 'mac-node-1',
          label: 'Studio Mac',
          connected: true,
          platform: 'darwin',
          cuaEnabled: true,
          cuaReady: true,
          localToolPermission: 'never',
        },
        {
          id: 'boxd-primary',
          label: 'BoxD Execution Computer',
          connected: true,
          platform: 'linux',
          cuaEnabled: false,
          cuaReady: false,
          localToolPermission: 'ask',
        },
      ],
    });
    const setHostSettingsSpy = vi.spyOn(api, 'setHostSettings').mockResolvedValue({
      pinnedAgentIds: [],
      sidebarSections: [],
      notifications: { isEnabled: true },
      localToolPermission: 'ask',
      localToolPermissionByMachineId: { 'mac-node-1': 'always' },
    });

    render(<ComputersSettingsPanel />);

    const macPerm = await screen.findByTestId('computer-perm-select-mac-node-1');
    const boxPerm = screen.getByTestId('computer-perm-select-boxd-primary');
    expect(macPerm).toHaveTextContent('从不允许');
    expect(boxPerm).toHaveTextContent('每次询问');

    fireEvent.click(macPerm);
    const alwaysOpt = await screen.findByRole('option', { name: '始终允许' });
    fireEvent.click(alwaysOpt);

    await waitFor(() => {
      expect(setHostSettingsSpy).toHaveBeenCalledWith({
        localToolPermission: 'always',
        localToolPermissionMachineId: 'mac-node-1',
      });
    });
    expect(useSessionStore.getState().hostSettings.localToolPermission).toBe('ask');
    expect(useSessionStore.getState().hostSettings.localToolPermissionByMachineId?.['mac-node-1']).toBe('always');
  });

  it('shows Plugins and Connected Apps as sibling top-level Settings entries and embeds Connected Apps inline', async () => {
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] } as never);
    vi.spyOn(api, 'getPluginMarketplace').mockResolvedValue({ ok: true, items: [] } as never);
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });

    useUiStore.setState({ settingsOpen: true, settingsSection: 'plugins' });
    render(<SettingsModal />);

    const extGroup = screen.getByTestId('settings-group-extensions');
    const pluginsNav = extGroup.querySelector('[data-testid="settings-nav-plugins"]');
    const connectorsNav = extGroup.querySelector('[data-testid="settings-nav-connectors"]');
    expect(pluginsNav).toBeTruthy();
    expect(connectorsNav).toBeTruthy();
    expect(pluginsNav).toHaveTextContent('插件');
    expect(connectorsNav).toHaveTextContent('连接应用');

    expect(await screen.findByTestId('settings-panel-plugins')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-open-connectors-modal-btn')).toBeNull();
    expect(screen.queryByText(/打开连接应用中心/)).toBeNull();

    fireEvent.click(connectorsNav!);

    expect(await screen.findByTestId('settings-panel-connectors')).toBeInTheDocument();
    expect(screen.getByTestId('connectors-embedded-center')).toBeInTheDocument();
    expect(screen.getByTestId('connectors-tab-catalog')).toBeInTheDocument();
    expect(screen.getByTestId('connectors-tab-accounts')).toBeInTheDocument();
    expect(screen.getByTestId('connectors-tab-permissions')).toBeInTheDocument();
    expect(useUiStore.getState().connectorsOpen).toBe(false);

    // Switching tabs inline must never pop ConnectorsModal
    fireEvent.click(screen.getByTestId('connectors-tab-accounts'));
    expect(useUiStore.getState().connectorsOpen).toBe(false);
    expect(screen.getByTestId('settings-panel-connectors')).toBeInTheDocument();
  });
});
