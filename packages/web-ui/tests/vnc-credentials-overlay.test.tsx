import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { AgentSummary } from '@rokbot/protocol';
import { CloudComputerModal } from '@/components/computer/CloudComputerModal';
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

describe('CloudComputerModal VNC credentials phase', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({
      agents: [makeAgent('bot-host', 'Host Bot')],
      selectedAgentId: 'bot-host',
    });
    useUiStore.setState({
      computerModal: null,
      foreverBoxRevisionByAgent: {},
      toasts: [],
    });
  });

  it('dismisses connecting and watch overlays when noVNC requests credentials', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-host',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=host-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18080${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-host', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();
      expect(screen.getByTestId('computer-watch-overlay')).toBeInTheDocument();

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              rokbotVnc: 1,
              event: 'credentials',
              phase: 'credentials',
              credentialsRequired: true,
              connected: false,
            },
            source: iframe.contentWindow,
          }),
        );
      });

      await waitFor(() => {
        expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
        expect(screen.queryByTestId('computer-watch-overlay')).not.toBeInTheDocument();
      });

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              rokbotVnc: 1,
              phase: 'connected',
              connected: true,
            },
            source: iframe.contentWindow,
          }),
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('computer-watch-overlay')).toBeInTheDocument();
      });
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });
});
