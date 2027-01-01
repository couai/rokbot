import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import {
  MarkdownContent,
  extractLocalCanvasId,
  routeInAppDeepLink,
} from '@/components/chat/MarkdownContent';
import { CloudComputerModal, resolveActiveVncNode } from '@/components/computer/CloudComputerModal';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name = id): AgentSummary {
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

describe('Wave 61 Web UI security & state hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      lang: 'en',
      appearance: 'light',
      authenticated: true,
      activeAccount: null,
    } as never);
    useRosterStore.setState({
      agents: [makeAgent('bot-w61', 'Wave61Bot')],
      selectedAgentId: 'bot-w61',
    });
    useUiStore.setState({
      computerModal: null,
      foreverBoxRevisionByAgent: {},
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. P1 #1: Restrict /canvas/app/<id> in-app routing in MarkdownContent', () => {
    it('rejects third-party /canvas/app/<id> URLs, protocol-relative URLs, and query-param bypasses', () => {
      useSessionStore.setState({
        activeAccount: {
          id: 'acct-1',
          gatewayUrl: 'https://gateway.rokbot.test:8443',
          publicServer: 'https://public.rokbot.test',
          deviceId: 'dev-1',
          label: 'Test Host',
          pairedAt: 1,
        },
      });

      const canvasEvents: unknown[] = [];
      const onOpenCanvas = (e: Event) => {
        canvasEvents.push((e as CustomEvent).detail);
      };
      window.addEventListener('rokbot:open-canvas', onOpenCanvas);

      try {
        expect(extractLocalCanvasId('https://third-party.example/canvas/app/cnv-123')).toBeNull();
        expect(extractLocalCanvasId('http://evil.example/canvas/app/cnv-123?x=1')).toBeNull();
        expect(extractLocalCanvasId('//third-party.example/canvas/app/cnv-123')).toBeNull();
        expect(extractLocalCanvasId('https://third-party.example/?next=/canvas/app/cnv-123')).toBeNull();
        expect(extractLocalCanvasId('/?next=/canvas/app/cnv-123')).toBeNull();
        expect(extractLocalCanvasId('http://127.0.0.1:18990/canvas/app/cnv-other')).toBeNull();

        expect(routeInAppDeepLink('https://third-party.example/canvas/app/cnv-123', 'Evil')).toBe(false);
        expect(canvasEvents).toHaveLength(0);

        // Render Markdown with both third-party and relative/gateway canvas links
        const md = [
          '[ThirdParty](https://third-party.example/canvas/app/cnv-123)',
          '[RelativeCanvas](/canvas/app/cnv-rel-1)',
          '[GatewayCanvas](https://gateway.rokbot.test:8443/canvas/app/cnv-gw-1)',
          '[PublicCanvas](https://public.rokbot.test/canvas/app/cnv-pub-1)',
        ].join('\n\n');

        render(<MarkdownContent content={md} />);

        const thirdPartyEl = screen.getByText('ThirdParty').closest('a');
        expect(thirdPartyEl).not.toBeNull();
        expect(thirdPartyEl?.getAttribute('data-testid')).not.toBe('inapp-deep-link');
        expect(thirdPartyEl?.getAttribute('href')).toBe('https://third-party.example/canvas/app/cnv-123');
        expect(thirdPartyEl?.getAttribute('target')).toBe('_blank');

        const relEl = screen.getByText('RelativeCanvas').closest('a');
        expect(relEl?.getAttribute('data-testid')).toBe('inapp-deep-link');
        fireEvent.click(relEl!);
        expect(canvasEvents).toContainEqual({ canvasId: 'cnv-rel-1', title: 'RelativeCanvas' });

        const gwEl = screen.getByText('GatewayCanvas').closest('a');
        expect(gwEl?.getAttribute('data-testid')).toBe('inapp-deep-link');
        fireEvent.click(gwEl!);
        expect(canvasEvents).toContainEqual({ canvasId: 'cnv-gw-1', title: 'GatewayCanvas' });

        const pubEl = screen.getByText('PublicCanvas').closest('a');
        expect(pubEl?.getAttribute('data-testid')).toBe('inapp-deep-link');
        fireEvent.click(pubEl!);
        expect(canvasEvents).toContainEqual({ canvasId: 'cnv-pub-1', title: 'PublicCanvas' });
      } finally {
        window.removeEventListener('rokbot:open-canvas', onOpenCanvas);
      }
    });

    it('continues routing window.location.origin /canvas/app/<id> and explicit canvas schemes locally', () => {
      const origin =
        typeof window !== 'undefined' && /^https?:$/i.test(window.location.protocol)
          ? window.location.origin
          : 'https://web.rokbot.local';
      useSessionStore.setState({
        activeAccount: {
          id: 'acct-2',
          gatewayUrl: origin,
          deviceId: 'dev-2',
          label: 'Same Origin',
          pairedAt: 1,
        },
      });

      const canvasEvents: unknown[] = [];
      const onOpenCanvas = (e: Event) => {
        canvasEvents.push((e as CustomEvent).detail);
      };
      window.addEventListener('rokbot:open-canvas', onOpenCanvas);

      try {
        expect(routeInAppDeepLink(`${origin}/canvas/app/cnv-same-origin`, 'SameOrigin')).toBe(true);
        expect(routeInAppDeepLink('canvas://cnv-scheme-1', 'Scheme')).toBe(true);
        expect(routeInAppDeepLink('rokbot://canvas/cnv-rok-1', 'Rok')).toBe(true);
        expect(routeInAppDeepLink('#cnv-hash-1', 'Hash')).toBe(true);

        expect(canvasEvents).toEqual([
          { canvasId: 'cnv-same-origin', title: 'SameOrigin' },
          { canvasId: 'cnv-scheme-1', title: 'Scheme' },
          { canvasId: 'cnv-rok-1', title: 'Rok' },
          { canvasId: 'cnv-hash-1', title: 'Hash' },
        ]);
      } finally {
        window.removeEventListener('rokbot:open-canvas', onOpenCanvas);
      }
    });
  });

  describe('2. P1 #5: CloudComputerModal selectedNodeId / cloud-node-switcher honesty', () => {
    it('selects the active VNC-backed node instead of list[0] and disables non-VNC desktop nodes', async () => {
      const macNode = {
        id: 'mac-node-1',
        label: 'Studio Mac',
        connected: true,
        platform: 'darwin',
        capabilities: ['gui', 'exec'],
      };
      const boxdNode = {
        id: 'boxd-primary',
        label: 'BoxD Execution Computer',
        connected: true,
        platform: 'linux',
        capabilities: ['gui', 'exec', 'files', 'vnc'],
      };

      expect(
        resolveActiveVncNode([macNode, boxdNode], {
          agentId: 'bot-w61',
          state: 'running',
          vncUrl: '/vnc/desktop/vnc.html?ticket=t-61',
        })?.id,
      ).toBe('boxd-primary');

      vi.spyOn(api, 'getComputers').mockResolvedValue({
        available: true,
        computers: [macNode, boxdNode],
      });
      vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
        agentId: 'bot-w61',
        state: 'running',
        vncUrl: '/vnc/desktop/vnc.html?ticket=t-61',
      });
      const origResolve = api.transport.resolveVncUrl;
      api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

      try {
        useUiStore.getState().openComputerModal('bot-w61', { initialInteractive: true });
        render(<CloudComputerModal />);

        await screen.findByTestId('novnc-iframe');
        await userEvent.click(screen.getByTestId('computer-more-btn'));

        const switcher = await screen.findByTestId('cloud-node-switcher');
        await waitFor(() => {
          expect(switcher).toHaveTextContent('BoxD Execution Computer');
        });
        expect(switcher).not.toHaveTextContent('Studio Mac');
        expect(switcher).not.toBeDisabled();

        // Opening the switcher shows Studio Mac as disabled & non-selectable
        await userEvent.click(switcher);
        const listbox = await screen.findByTestId('cloud-node-switcher-listbox');
        const options = Array.from(listbox.querySelectorAll('[role="option"]'));
        const macOpt = options.find((el) => el.textContent?.includes('Studio Mac')) as HTMLButtonElement;
        const boxdOpt = options.find((el) =>
          el.textContent?.includes('BoxD Execution Computer'),
        ) as HTMLButtonElement;

        expect(boxdOpt.getAttribute('aria-selected')).toBe('true');
        expect(boxdOpt.disabled).toBe(false);
        expect(macOpt.disabled).toBe(true);
        expect(macOpt.getAttribute('aria-disabled')).toBe('true');
        expect(macOpt).toHaveTextContent('VNC unsupported');

        // Clicking disabled desktop node must not change selection to Studio Mac
        await act(async () => {
          fireEvent.click(macOpt);
        });
        expect(switcher).toHaveTextContent('BoxD Execution Computer');
      } finally {
        api.transport.resolveVncUrl = origResolve;
      }
    });

    it('disables cloud-node-switcher when only one node exists or when only non-VNC nodes exist', async () => {
      const macOnly = {
        id: 'mac-node-1',
        label: 'Studio Mac',
        connected: true,
        platform: 'darwin',
        capabilities: ['gui', 'exec'],
      };
      vi.spyOn(api, 'getComputers').mockResolvedValue({
        available: true,
        computers: [macOnly],
      });
      vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
        agentId: 'bot-w61',
        state: 'running',
        hostname: 'cloud-box-01',
        vncUrl: '/vnc/desktop/vnc.html?ticket=t-61b',
      });
      const origResolve = api.transport.resolveVncUrl;
      api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

      try {
        useUiStore.getState().openComputerModal('bot-w61', { initialInteractive: true });
        render(<CloudComputerModal />);

        await screen.findByTestId('novnc-iframe');
        await userEvent.click(screen.getByTestId('computer-more-btn'));

        const switcher = await screen.findByTestId('cloud-node-switcher');
        await waitFor(() => {
          expect(switcher).toBeDisabled();
        });
        expect(switcher).toHaveTextContent('cloud-box-01');
        expect(switcher).not.toHaveTextContent('Studio Mac');
      } finally {
        api.transport.resolveVncUrl = origResolve;
      }
    });
  });
});
