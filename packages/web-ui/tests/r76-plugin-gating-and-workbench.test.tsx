import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { PluginMarketplacePanel } from '@/components/plugins/PluginMarketplacePanel';
import {
  clearPluginRuntimeCacheForTesting,
  isPluginEnabledInRuntime,
  normalizePluginRuntimePayload,
  usePluginRuntime,
} from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { ComputersSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { Sidebar } from '@/components/workspace/Sidebar';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type PluginRuntimePayload } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

function makeEmptyRuntime(overrides: Partial<PluginRuntimePayload> = {}): PluginRuntimePayload {
  return {
    ok: true,
    themeTokens: {},
    slots: {
      'home.banner': [],
      'chat.banner': [],
      'chat.header.actions': [],
      'chat.composer.actions': [],
      'chat.message.actions': [],
      'botDetail.sections': [],
      'computer.node.card': [],
      'settings.panel': [],
      'workspace.workbench': [],
      'message.card': [],
    },
    workbenchTabs: [],
    slashCommands: [],
    tools: [],
    plugins: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  clearPluginRuntimeCacheForTesting();
  delete (window as { rokbotDesktop?: unknown }).rokbotDesktop;
  useUiStore.setState({
    workspaceMode: 'chat',
    activeWorkbenchTabId: null,
    mountedWorkbenchTabs: [],
    workbenchParams: {},
    settingsOpen: false,
    settingsSection: 'account',
    connectorsOpen: false,
    pluginRuntimeRevision: 0,
  });
  useSessionStore.setState({
    lang: 'zh',
    appearance: 'light',
    authenticated: true,
    activeAccount: {
      id: 'acc-admin',
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-1',
      label: 'Admin',
      user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      pairedAt: 1,
    },
  });
  useRosterStore.setState({ agents: [] });
  vi.restoreAllMocks();
});

describe('r76 strict plugin gating, workbench recovery & titlebar clearance', () => {
  it('normalizePluginRuntimePayload handles entryUrl-only tabs, filters disabled plugins, and handles legacy responses', () => {
    const normalized = normalizePluginRuntimePayload({
      ok: true,
      plugins: [
        { id: 'agy-remote', enabled: true },
        { id: 'coding-agents', enabled: false },
      ],
      workbenchTabs: [
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: '反重力远程', en: 'AGY Remote' },
          renderMode: 'iframe',
          entryUrl: '/plugins/agy-remote/',
        },
        {
          id: 'coding-workbench',
          pluginId: 'coding-workbench',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          renderMode: 'native-component',
          componentId: 'coding-workbench',
        },
      ],
    });
    expect(normalized?.workbenchTabs?.map((t) => t.id)).toEqual(['agy-remote']);
    expect(normalized?.workbenchTabs?.[0]?.uiPath).toBe('/plugins/agy-remote/');
    expect(isPluginEnabledInRuntime(normalized, 'agy-remote')).toBe(true);
    expect(isPluginEnabledInRuntime(normalized, 'coding-workbench')).toBe(false);

    // Legacy host without workbenchTabs: only synthesizes enabled plugins
    const legacy = normalizePluginRuntimePayload({
      ok: true,
      plugins: [{ id: 'agy-remote', enabled: true }],
    });
    expect(legacy?.workbenchTabs?.map((t) => t.id)).toEqual(['agy-remote', 'agy-lan-ports']);

    const legacyEmpty = normalizePluginRuntimePayload({
      ok: true,
      plugins: [{ id: 'agy-remote', enabled: false }],
    });
    expect(legacyEmpty?.workbenchTabs).toEqual([]);
  });

  it('PluginWorkbenchHub shows empty state with zero uninstalled tabs and applies Windows overlay clearance', async () => {
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(makeEmptyRuntime());
    const listMachinesSpy = vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    (window as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'win32',
      window: { getState: vi.fn(), onStateChange: vi.fn() },
    };

    useUiStore.getState().openWorkbenchTab('agy-remote');
    render(<PluginWorkbenchHub />);

    await waitFor(() => {
      expect(screen.getByTestId('workbench-empty-state')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('workbench-tab-agy-remote')).toBeNull();
    expect(screen.queryByTestId('workbench-tab-coding-workbench')).toBeNull();
    expect(screen.queryByTestId('workbench-tab-agy-lan-ports')).toBeNull();
    expect(screen.getByTestId('workbench-header').className).toContain('pr-[152px]');
    expect(listMachinesSpy).not.toHaveBeenCalled();
  });

  it('PluginWorkbenchHub renders friendly error card instead of raw 404 JSON when ticket issuance fails', async () => {
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(
      makeEmptyRuntime({
        workbenchTabs: [
          {
            id: 'agy-remote',
            pluginId: 'agy-remote',
            title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
            icon: 'monitor',
            renderMode: 'iframe',
            entryUrl: '/plugins/agy-remote/',
            keepAlive: true,
            order: 10,
          },
        ],
      }),
    );
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    const err = Object.assign(new Error('页面不存在'), { status: 404 });
    vi.spyOn(api, 'issuePluginUiTicket').mockRejectedValue(err);

    useUiStore.getState().openWorkbenchTab('agy-remote');
    render(<PluginWorkbenchHub />);

    await waitFor(() => {
      expect(screen.getByTestId('workbench-error-agy-remote')).toBeInTheDocument();
    });
    expect(screen.queryByTitle('Antigravity 远程')).toBeNull();
    expect(screen.getByText('前往插件管理')).toBeInTheDocument();
    expect(screen.getByText('重试')).toBeInTheDocument();
  });

  it('hides Sidebar workbench button, SettingsModal coding-workbench, and Computers agy-remote when plugins are uninstalled', async () => {
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue(makeEmptyRuntime());
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
    const listAgySpy = vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);

    const { unmount: unmountSidebar } = render(<Sidebar />);
    await waitFor(() => expect(api.getPluginRuntime).toHaveBeenCalled());
    expect(screen.queryByTestId('sidebar-workbench-btn')).toBeNull();
    unmountSidebar();

    useUiStore.setState({ settingsOpen: true, settingsSection: 'account' });
    const { unmount: unmountSettings } = render(<SettingsModal />);
    await waitFor(() => expect(screen.getByTestId('settings-nav-connectors')).toBeInTheDocument());
    expect(screen.queryByTestId('settings-nav-coding-workbench')).toBeNull();
    unmountSettings();

    render(<ComputersSettingsPanel />);
    await waitFor(() => expect(api.getComputers).toHaveBeenCalled());
    expect(screen.queryByTestId('computers-agy-remote-section')).toBeNull();
    expect(listAgySpy).not.toHaveBeenCalled();
  });

  it('isolates usePluginRuntime cache per activeAccount.id', async () => {
    const spy = vi.spyOn(api, 'getPluginRuntime').mockImplementation(async () => {
      const accId = useSessionStore.getState().activeAccount?.id;
      return makeEmptyRuntime({
        workbenchTabs:
          accId === 'acc-a'
            ? [
                {
                  id: 'agy-remote',
                  pluginId: 'agy-remote',
                  title: { zh: 'AGY', en: 'AGY' },
                  renderMode: 'iframe',
                  entryUrl: '/plugins/agy-remote/',
                },
              ]
            : [],
      });
    });

    const Probe: React.FC = () => {
      const { runtime } = usePluginRuntime();
      return <div data-testid="tab-count">{runtime?.workbenchTabs?.length ?? -1}</div>;
    };

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-a',
        gatewayUrl: 'http://a.test',
        deviceId: 'dev-a',
        label: 'A',
        user: { id: 'ua', username: 'a', displayName: 'A', role: 'admin' },
        pairedAt: 1,
      },
    });
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('tab-count')).toHaveTextContent('1'));

    useSessionStore.setState({
      activeAccount: {
        id: 'acc-b',
        gatewayUrl: 'http://b.test',
        deviceId: 'dev-b',
        label: 'B',
        user: { id: 'ub', username: 'b', displayName: 'B', role: 'admin' },
        pairedAt: 2,
      },
    });
    await waitFor(() => expect(screen.getByTestId('tab-count')).toHaveTextContent('0'));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('PluginMarketplacePanel hides UI panel button when installed plugin is disabled', async () => {
    vi.spyOn(api, 'getPluginMarketplace').mockResolvedValue({
      ok: true,
      items: [
        {
          id: 'coding-workbench',
          name: { zh: '编码工作台', en: 'Coding Workbench' },
          description: { zh: 'desc', en: 'desc' },
          category: 'development',
          version: '1.0.0',
          author: 'RokBot',
          hasUi: true,
          installed: true,
          enabled: false,
          permissions: [],
          tags: [],
        },
      ],
    } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({
      ok: true,
      machines: [
        {
          machineId: 'local',
          plugins: [
            {
              id: 'coding-workbench',
              name: '编码工作台',
              nameI18n: { zh: '编码工作台', en: 'Coding Workbench' },
              description: 'desc',
              descriptionI18n: { zh: 'desc', en: 'desc' },
              icon: 'code',
              category: 'development',
              version: '1.0.0',
              author: 'RokBot',
              experimental: false,
              thirdParty: false,
              removable: true,
              enabled: false,
              available: true,
              running: false,
              hasUi: true,
              source: 'marketplace',
              capabilities: [],
              permissions: [],
            },
          ],
        },
      ],
    } as never);
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'listConnectorAccounts').mockResolvedValue([]);

    render(<PluginMarketplacePanel />);
    await waitFor(() => expect(screen.getByText('编码工作台')).toBeInTheDocument());
    expect(screen.queryByTestId('plugin-open-ui-coding-workbench')).toBeNull();
  });
});
