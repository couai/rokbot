import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, act } from '@testing-library/react';
import { PluginSandboxedDrawer } from '@/components/plugins/PluginSlotRenderer';
import { HostLocalCache } from '@/storage/local-cache';
import { useRosterStore } from '@/stores/roster-store';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import type { TransportAccount } from '@/transport/transport';

function makeAccount(id: string, gatewayUrl = 'http://127.0.0.1:18990'): TransportAccount {
  return {
    id,
    label: `Account ${id}`,
    gatewayUrl,
    token: `tok-${id}`,
    deviceId: `dev-${id}`,
    user: { id: `u-${id}`, username: id, displayName: id, role: 'admin' },
    pairedAt: 1,
  };
}

describe('Wave 55-DW P2: account-switch UI reset & PluginSandboxedDrawer defense-in-depth', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    useUiStore.setState({ pluginDrawer: null });
    vi.restoreAllMocks();
  });

  it('resetWorkspaceForAccountSwitch clears all Host/account-scoped UI store state', () => {
    const cache = new HostLocalCache('wave55-acct-a');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      cache,
      hostId: cache.hostId,
      activeAccount: makeAccount('acc-a'),
      sessionGeneration: 4,
    });
    useRosterStore.setState({
      agents: [{ id: 'bot-a', name: 'Alpha', isGroup: false } as never],
      selectedAgentId: 'bot-a',
    });

    useUiStore.setState({
      workspaceMode: 'workbench',
      activeWorkbenchTabId: 'agy-remote',
      mountedWorkbenchTabs: ['agy-remote', 'coding-workbench'],
      workbenchParams: { 'agy-remote': { conversationId: 'conv-secret', projectId: 'proj-1' } },
      rightPanelOpen: true,
      rightPanelTab: 'stage',
      rightPanelWidth: 420,
      sidebarWidth: 300,
      stageItem: { id: 'stage-1', kind: 'code', title: 'Secret.ts', content: 'top-secret' },
      computerModal: { agentId: 'bot-a', initialInteractive: true, windowIndex: 2 },
      agentExchangeTarget: { agentId: 'bot-a', peerAgentId: 'bot-b', peerName: 'Beta' },
      vncThumbnailByAgent: { 'bot-a': { dataUrl: 'data:image/png;base64,AA==', updatedAtMs: 123 } },
      foreverBoxRevisionByAgent: { 'bot-a': 9 },
      activeContextEntryId: 'ctx-1',
      pendingComposerQuote: 'secret quote',
      pendingJumpEntryId: 'entry-99',
      settingsOpen: true,
      settingsHighlightId: 'vault',
      usageFilterAgentId: 'bot-a',
      connectorsOpen: true,
      tasksHubOpen: true,
      traysOpen: true,
      templatesOpen: true,
      pluginStudioOpen: true,
      newBotOpen: true,
      newGroupOpen: true,
      hiddenDrawerOpen: true,
      pendingIncomingCallId: 'call-1',
      appUpdateNotice: { platform: 'darwin', versionName: '9.9.9', source: 'push' },
      voiceCallAgentId: 'bot-a',
      searchOpen: true,
      notificationsOpen: true,
      accountSwitcherOpen: true,
      pluginDrawer: { pluginId: 'notes', title: 'Notes', url: '/plugins/notes/' },
      lightbox: { images: [{ id: 'img-1', src: 'data:image/png;base64,AA==', name: 'x.png' }], index: 0 },
      toolDrawerEntry: { id: 'tool-1' } as never,
    });

    resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });

    const ui = useUiStore.getState();
    expect(ui.workspaceMode).toBe('chat');
    expect(ui.activeWorkbenchTabId).toBeNull();
    expect(ui.mountedWorkbenchTabs).toEqual([]);
    expect(ui.workbenchParams).toEqual({});
    expect(ui.stageItem).toBeNull();
    expect(ui.rightPanelTab).toBe('detail');
    expect(ui.computerModal).toBeNull();
    expect(ui.agentExchangeTarget).toBeNull();
    expect(ui.vncThumbnailByAgent).toEqual({});
    expect(ui.foreverBoxRevisionByAgent).toEqual({});
    expect(ui.activeContextEntryId).toBeNull();
    expect(ui.pendingComposerQuote).toBeNull();
    expect(ui.pendingJumpEntryId).toBeNull();
    expect(ui.settingsOpen).toBe(false);
    expect(ui.settingsHighlightId).toBeNull();
    expect(ui.usageFilterAgentId).toBeNull();
    expect(ui.connectorsOpen).toBe(false);
    expect(ui.tasksHubOpen).toBe(false);
    expect(ui.traysOpen).toBe(false);
    expect(ui.templatesOpen).toBe(false);
    expect(ui.pluginStudioOpen).toBe(false);
    expect(ui.newBotOpen).toBe(false);
    expect(ui.newGroupOpen).toBe(false);
    expect(ui.hiddenDrawerOpen).toBe(false);
    expect(ui.pendingIncomingCallId).toBeNull();
    expect(ui.appUpdateNotice).toBeNull();
    expect(ui.voiceCallAgentId).toBeNull();
    expect(ui.searchOpen).toBe(false);
    expect(ui.notificationsOpen).toBe(false);
    expect(ui.accountSwitcherOpen).toBe(false);
    expect(ui.pluginDrawer).toBeNull();
    expect(ui.lightbox).toBeNull();
    expect(ui.toolDrawerEntry).toBeNull();

    // User-local layout dimensions are preserved
    expect(ui.rightPanelWidth).toBe(420);
    expect(ui.sidebarWidth).toBe(300);
  });

  it('PluginSandboxedDrawer enforces isTrustedPluginBridgeUrl before elevating agy-remote to unsandboxed interactive iframe', () => {
    useSessionStore.setState({
      activeAccount: makeAccount('acc-1', 'https://trusted-host.rokbot.example'),
    });

    // 1. Untrusted external origin even with pluginId='agy-remote' and /plugins/agy-remote/ path MUST stay sandboxed
    useUiStore.setState({
      pluginDrawer: {
        pluginId: 'agy-remote',
        title: 'Evil AGY Spoof',
        url: 'https://evil-attacker.example/plugins/agy-remote/?ticket=t1',
      },
    });
    const { rerender } = render(<PluginSandboxedDrawer />);
    expect(screen.queryByTestId('plugin-interactive-iframe')).not.toBeInTheDocument();
    const sandboxed = screen.getByTestId('plugin-sandboxed-iframe') as HTMLIFrameElement;
    expect(sandboxed.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    // 2. Trusted host origin with agy-remote renders interactive iframe
    act(() => {
      useUiStore.setState({
        pluginDrawer: {
          pluginId: 'agy-remote',
          title: 'Trusted AGY',
          url: 'https://trusted-host.rokbot.example/plugins/agy-remote/?ticket=t1',
        },
      });
    });
    rerender(<PluginSandboxedDrawer />);
    expect(screen.getByTestId('plugin-interactive-iframe')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-sandboxed-iframe')).not.toBeInTheDocument();

    // 3. Relative /plugins/agy-remote/ URL renders interactive iframe
    act(() => {
      useUiStore.setState({
        pluginDrawer: {
          pluginId: 'agy-remote',
          title: 'Relative AGY',
          url: '/plugins/agy-remote/?ticket=t2',
        },
      });
    });
    rerender(<PluginSandboxedDrawer />);
    expect(screen.getByTestId('plugin-interactive-iframe')).toBeInTheDocument();

    // 4. With activeAccount=null, untrusted external URL stays sandboxed
    act(() => {
      useSessionStore.setState({ activeAccount: null });
      useUiStore.setState({
        pluginDrawer: {
          pluginId: 'agy-remote',
          title: 'No Account External',
          url: 'https://evil-attacker.example/plugins/agy-remote/?ticket=t3',
        },
      });
    });
    rerender(<PluginSandboxedDrawer />);
    expect(screen.queryByTestId('plugin-interactive-iframe')).not.toBeInTheDocument();
    expect(screen.getByTestId('plugin-sandboxed-iframe')).toBeInTheDocument();
  });
});
