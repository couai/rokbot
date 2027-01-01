import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentSummary, ModelRoutingConfig } from '@rokbot/protocol';
import { CloudComputerModal } from '@/components/computer/CloudComputerModal';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastMessageTimestampMs: 1_700_000_000_000,
    lastMessagePreview: 'Ready',
  } as unknown as AgentSummary;
}

describe('Round 30: Cloud Computer auto-enable, official clean UI (no Canvas), auto bidirectional clipboard sync', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({
      agents: [makeAgent('bot-test', 'test')],
      selectedAgentId: 'bot-test',
    });
    useUiStore.setState({
      rightPanelOpen: true,
      rightPanelTab: 'computer',
      computerModal: null,
      foreverBoxRevisionByAgent: {},
      toasts: [],
    });
  });

  it('omits Interactive Canvas and manual clipboard/node clutter from Computer tab', async () => {
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: { profiles: [], botRoutes: {} } as unknown as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-test',
      state: 'running',
      vncUrl: '/vnc/fork/vnc.html?ticket=t-30&token=11',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      render(<BotDetailPanel />);
      await userEvent.click(await screen.findByTestId('detail-tab-computer'));
      expect(await screen.findByTestId('detail-computer-tab')).toBeInTheDocument();
      expect(screen.getByTestId('bot-screen-preview-card')).toBeInTheDocument();
      expect(screen.getByTestId('computer-clipboard-auto-badge')).toHaveTextContent('剪贴板自动同步');

      // Removed clutter
      expect(screen.queryByTestId('detail-canvas-tab')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-clipboard-sync')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-clipboard-input')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-node-switcher')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-away-pause-btn')).not.toBeInTheDocument();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('auto-ensures stopped box on open and auto-syncs clipboard bidirectionally with zero manual clicks', async () => {
    const statusSpy = vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-test',
      state: 'stopped',
    });
    const ensureSpy = vi.spyOn(api, 'ensureForeverBox').mockResolvedValue({
      agentId: 'bot-test',
      state: 'running',
      vncUrl: '/vnc/fork/vnc.html?ticket=ensure-30&token=11',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    const readTextMock = vi.fn().mockResolvedValue('local-auto-text');
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: readTextMock, writeText: writeTextMock },
    });

    try {
      useUiStore.getState().openComputerModal('bot-test', { initialInteractive: false });
      render(<CloudComputerModal />);

      await waitFor(() => expect(statusSpy).toHaveBeenCalledWith('bot-test'));
      await waitFor(() => expect(ensureSpy).toHaveBeenCalledWith('bot-test'));
      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      const postMessageMock = vi.fn();
      const fakeContentWindow = { postMessage: postMessageMock };
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        value: fakeContentWindow,
      });

      // Simulate VNC connected -> automatically pulls local clipboard & sends to remote
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeContentWindow as unknown as Window,
          data: { rokbotVnc: 1, phase: 'connected', connected: true, viewOnly: true },
        }),
      );
      await waitFor(() => {
        expect(postMessageMock).toHaveBeenCalledWith(
          { rokbotVncCmd: 'sendClipboard', text: 'local-auto-text' },
          'http://127.0.0.1:18990',
        );
      });

      // Simulate remote clipboard update -> automatically writes to local system clipboard without manual Copy click
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeContentWindow as unknown as Window,
          data: { rokbotVnc: 1, event: 'clipboard', remoteClipboard: 'remote-auto-copy' },
        }),
      );
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith('remote-auto-copy');
      });

      // Enter control mode -> redundant manual Copy/Paste/Teach buttons are gone from primary bar
      await userEvent.click(screen.getByTestId('computer-take-control-btn'));
      expect(screen.queryByTestId('computer-copy-selection-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-paste-text-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-teach-record-btn')).not.toBeInTheDocument();

      // More menu shows read-only Auto clipboard sync status: On
      await userEvent.click(screen.getByTestId('computer-more-btn'));
      expect(screen.getByTestId('computer-auto-clipboard-status')).toHaveTextContent('剪贴板自动同步');
      expect(screen.getByTestId('computer-auto-clipboard-status')).toHaveTextContent('已开启');
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });
});
