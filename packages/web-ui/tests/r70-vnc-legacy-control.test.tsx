import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

describe('Round 70: CloudComputerModal legacy unbridged fallback & viewOnly race protection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({
      agents: [makeAgent('bot-legacy', 'Legacy Bot')],
      selectedAgentId: 'bot-legacy',
    });
    useUiStore.setState({
      computerModal: null,
      foreverBoxRevisionByAgent: {},
      toasts: [],
    });
  });

  it('reloads iframe with view_only=false when taking control against unbridged Legacy Host noVNC, and back to view_only=true when stopping', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-legacy',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=legacy-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-legacy', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      const modal = screen.getByTestId('cloud-computer-modal');

      expect(modal.dataset.state).toBe('watch');
      expect(iframe.getAttribute('src')).toContain('view_only=true');
      expect(screen.getByTestId('computer-watch-overlay')).toBeInTheDocument();

      // No { rokbotVnc: 1 } bridge message has arrived yet
      await userEvent.click(screen.getByTestId('computer-take-control-btn'));

      await waitFor(() => {
        expect(modal.dataset.state).toBe('control');
        expect(screen.queryByTestId('computer-watch-overlay')).not.toBeInTheDocument();
        const nextSrc = screen.getByTestId('novnc-iframe').getAttribute('src') ?? '';
        expect(nextSrc).toContain('view_only=false');
        expect(nextSrc).toContain('sandInteractive=1');
        expect(nextSrc).toContain('_r=1');
      });

      // Stopping control reloads back to view_only=true
      await userEvent.click(screen.getByTestId('computer-stop-control-btn'));

      await waitFor(() => {
        expect(modal.dataset.state).toBe('watch');
        expect(screen.getByTestId('computer-watch-overlay')).toBeInTheDocument();
        const nextSrc = screen.getByTestId('novnc-iframe').getAttribute('src') ?? '';
        expect(nextSrc).toContain('view_only=true');
        expect(nextSrc).not.toContain('sandInteractive=1');
        expect(nextSrc).toContain('_r=2');
      });
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('toggles viewOnly via postMessage without reloading iframe when bridge is active', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-legacy',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=bridged-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-legacy', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      const initialSrc = iframe.getAttribute('src') ?? '';
      const postMessageMock = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        value: { postMessage: postMessageMock },
      });

      // Flush passive effects on stageVncSrc before announcing bridge readiness
      await act(async () => {});
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'connected', connected: true, viewOnly: true },
          }),
        );
      });

      await waitFor(() => {
        expect(postMessageMock).toHaveBeenCalledWith(
          { rokbotVncCmd: 'setViewOnly', value: true },
          'http://127.0.0.1:18990',
        );
      });
      postMessageMock.mockClear();

      await userEvent.click(screen.getByTestId('computer-take-control-btn'));

      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'setViewOnly', value: false },
        'http://127.0.0.1:18990',
      );
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'focus' },
        'http://127.0.0.1:18990',
      );
      expect(screen.getByTestId('novnc-iframe').getAttribute('src')).toBe(initialSrc);
      expect(screen.queryByTestId('computer-watch-overlay')).not.toBeInTheDocument();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('ignores stale viewOnly=true messages after taking control and re-syncs desired mode', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-legacy',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=race-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-legacy', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      const modal = screen.getByTestId('cloud-computer-modal');
      const postMessageMock = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        value: { postMessage: postMessageMock },
      });

      // Flush passive effects on stageVncSrc before bridge handshake
      await act(async () => {});
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'connected', connected: true, viewOnly: true },
          }),
        );
      });

      await waitFor(() => {
        expect(postMessageMock).toHaveBeenCalledWith(
          { rokbotVncCmd: 'setViewOnly', value: true },
          'http://127.0.0.1:18990',
        );
      });
      await userEvent.click(screen.getByTestId('computer-take-control-btn'));
      expect(modal.dataset.state).toBe('control');
      expect(screen.queryByTestId('computer-watch-overlay')).not.toBeInTheDocument();

      postMessageMock.mockClear();

      // Stale in-flight message reporting viewOnly: true must NOT kick user back to watch mode
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'connected', connected: true, viewOnly: true },
          }),
        );
      });

      expect(modal.dataset.state).toBe('control');
      expect(screen.queryByTestId('computer-watch-overlay')).not.toBeInTheDocument();
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'setViewOnly', value: false },
        'http://127.0.0.1:18990',
      );
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });
});
