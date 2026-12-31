import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudComputerModal, sanitizeSafeHoldFrameUrl } from '@/components/computer/CloudComputerModal';
import { LoginPage } from '@/components/login/LoginPage';
import { clearPluginRuntimeCacheForTesting } from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Wave 25A security hardening', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Host',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1,
      },
    });
    useRosterStore.setState({
      selectedAgentId: 'bot-sec',
      agents: [{ id: 'bot-sec', name: 'SecBot', isGroup: false } as never],
    });
    useUiStore.setState({
      computerModal: null,
      workspaceMode: 'chat',
      activeWorkbenchTabId: null,
      mountedWorkbenchTabs: [],
      workbenchParams: {},
      pendingConnectLink: null,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    clearPluginRuntimeCacheForTesting();
    window.history.replaceState({}, '', '/');
    useUiStore.setState({ computerModal: null, pluginDrawer: null });
    vi.restoreAllMocks();
  });

  describe('CloudComputerModal postMessage fail-closed & holdFrame validation', () => {
    it('sanitizeSafeHoldFrameUrl allows only relative /..., http(s), blob:, and data:image/ URLs', () => {
      expect(sanitizeSafeHoldFrameUrl('/vnc/frame.png')).toBe('/vnc/frame.png');
      expect(sanitizeSafeHoldFrameUrl('https://host.example/frame.png')).toBe('https://host.example/frame.png');
      expect(sanitizeSafeHoldFrameUrl('http://127.0.0.1:8080/frame.png')).toBe('http://127.0.0.1:8080/frame.png');
      expect(sanitizeSafeHoldFrameUrl('blob:https://host.example/1234')).toBe('blob:https://host.example/1234');
      expect(sanitizeSafeHoldFrameUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
        'data:image/png;base64,iVBORw0KGgo=',
      );

      expect(sanitizeSafeHoldFrameUrl('javascript:alert(1)')).toBeNull();
      expect(sanitizeSafeHoldFrameUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
      expect(sanitizeSafeHoldFrameUrl('data:image/png,<script>')).toBeNull();
      expect(sanitizeSafeHoldFrameUrl('//evil.example/frame.png')).toBeNull();
      expect(sanitizeSafeHoldFrameUrl('vbscript:msgbox(1)')).toBeNull();
      expect(sanitizeSafeHoldFrameUrl('file:///etc/passwd')).toBeNull();
      expect(sanitizeSafeHoldFrameUrl('')).toBeNull();
    });

    it('rejects postMessage when source is null, mismatches contentWindow, or contentWindow is null', async () => {
      vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
      vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
        agentId: 'bot-sec',
        state: 'running',
        vncUrl: '/vnc/desktop/vnc.html?ticket=t-sec',
      });
      const origResolve = api.transport.resolveVncUrl;
      api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

      try {
        useUiStore.getState().openComputerModal('bot-sec', { initialInteractive: false });
        render(<CloudComputerModal />);

        const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
        expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

        // 1) Missing/null source -> must fail closed and remain connecting
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: null,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

        // 2) Mismatched source (parent window instead of iframe.contentWindow) -> must fail closed
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

        // 3) Null iframe.contentWindow -> must fail closed even if event.source is null
        const realWin = iframe.contentWindow;
        Object.defineProperty(iframe, 'contentWindow', {
          configurable: true,
          value: null,
        });
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: null,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

        // 4) Restore real contentWindow and test matching source + unsafe holdFrame rejection
        Object.defineProperty(iframe, 'contentWindow', {
          configurable: true,
          value: realWin,
        });
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: realWin,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();

        // Unsafe holdFrame schemes from matching source must be rejected
        for (const badHoldFrame of [
          'javascript:alert(1)',
          'data:text/html,<script>alert(1)</script>',
          '//evil.example/img.png',
        ]) {
          act(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                source: realWin,
                data: {
                  rokbotVnc: 1,
                  phase: 'reconnecting',
                  holdFrame: badHoldFrame,
                },
              }),
            );
          });
          expect(screen.getByTestId('computer-hold-frame-overlay')).toBeInTheDocument();
          expect(screen.queryByTestId('computer-hold-frame-img')).not.toBeInTheDocument();
        }

        // Valid data:image/ holdFrame renders the snapshot image
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: realWin,
              data: {
                rokbotVnc: 1,
                phase: 'reconnecting',
                holdFrame: 'data:image/png;base64,iVBORw0KGgo=',
              },
            }),
          );
        });
        expect(screen.getByTestId('computer-hold-frame-img')).toHaveAttribute(
          'src',
          'data:image/png;base64,iVBORw0KGgo=',
        );
      } finally {
        api.transport.resolveVncUrl = origResolve;
      }
    });
  });

  describe('PluginWorkbenchHub URL validation & sandbox isolation', () => {
    it('sandboxes third-party workbench iframes with allow-scripts allow-forms and no allow-same-origin', async () => {
      vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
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
        workbenchTabs: [
          {
            id: 'third-party-wb',
            pluginId: 'third-party-wb',
            title: { zh: '第三方工作台', en: 'Third Party WB' },
            renderMode: 'iframe',
            uiPath: '/plugins/third-party-wb/',
            order: 10,
          },
        ],
        slashCommands: [],
        tools: [],
        plugins: [{ id: 'third-party-wb', enabled: true } as never],
      });
      vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
        ok: true,
        ticket: 'tk-tp',
        uiUrl: '/plugins/third-party-wb/?ticket=tk-tp',
      });
      const origResolve = api.transport.resolvePluginUiUrl;
      api.transport.resolvePluginUiUrl = vi.fn(async (raw: string) => `https://host.example${raw}`);

      try {
        useUiStore.getState().openWorkbenchTab('third-party-wb');
        render(<PluginWorkbenchHub />);

        const iframe = (await screen.findByTitle('Third Party WB')) as HTMLIFrameElement;
        expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
        expect(iframe.getAttribute('src')).toContain('https://host.example/plugins/third-party-wb/?');
      } finally {
        api.transport.resolvePluginUiUrl = origResolve;
      }
    });

    it('rejects unsafe ticket/resolved URLs in PluginWorkbenchHub without rendering an iframe', async () => {
      vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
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
        workbenchTabs: [
          {
            id: 'evil-wb',
            pluginId: 'evil-wb',
            title: { zh: '恶意插件', en: 'Evil WB' },
            renderMode: 'iframe',
            uiPath: '/plugins/evil-wb/',
            order: 10,
          },
        ],
        slashCommands: [],
        tools: [],
        plugins: [{ id: 'evil-wb', enabled: true } as never],
      });
      vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
        ok: true,
        ticket: 'tk-bad',
        uiUrl: 'javascript:alert(1)',
      });

      useUiStore.getState().openWorkbenchTab('evil-wb');
      render(<PluginWorkbenchHub />);

      await waitFor(() => {
        expect(screen.getByTestId('workbench-error-evil-wb')).toBeInTheDocument();
      });
      expect(screen.queryByTitle('Evil WB')).not.toBeInTheDocument();
      expect(document.querySelector('iframe')).toBeNull();
    });
  });

  describe('LoginPage credential scrubbing via history.replaceState', () => {
    it('scrubs password and token params while preserving harmless query params and hash', () => {
      useSessionStore.setState({ authenticated: false, activeAccount: null });
      const replaceSpy = vi.spyOn(window.history, 'replaceState');

      window.history.replaceState(
        {},
        '',
        '/login?url=https%3A%2F%2Fhost.example.com&username=alice&password=secret-pw&token=tok-xyz&auto=1#section-2',
      );
      replaceSpy.mockClear();

      render(<LoginPage />);

      expect(replaceSpy).toHaveBeenCalledTimes(1);
      const cleanedUrl = String(replaceSpy.mock.calls[0]?.[2] ?? '');
      const parsed = new URL(cleanedUrl, 'http://localhost');
      expect(parsed.pathname).toBe('/login');
      expect(parsed.searchParams.has('password')).toBe(false);
      expect(parsed.searchParams.has('token')).toBe(false);
      expect(parsed.searchParams.get('url')).toBe('https://host.example.com');
      expect(parsed.searchParams.get('username')).toBe('alice');
      expect(parsed.searchParams.get('auto')).toBe('1');
      expect(parsed.hash).toBe('#section-2');
      expect(window.location.search).not.toContain('password');
      expect(window.location.search).not.toContain('token');
      expect(window.location.hash).toBe('#section-2');

      // Form still receives prefilled values
      expect((screen.getByTestId('login-username-input') as HTMLInputElement).value).toBe('alice');
      expect((screen.getByTestId('login-password-input') as HTMLInputElement).value).toBe('secret-pw');
    });

    it('scrubs ?connect= parameter on mount while preserving hash', () => {
      useSessionStore.setState({ authenticated: false, activeAccount: null });
      const deepUri =
        'rokbot-local://connect?url=https%3A%2F%2Fhost.example.com&username=bob&password=pw-123&auto=1';
      window.history.replaceState({}, '', `/?connect=${encodeURIComponent(deepUri)}&tab=chat#done`);

      render(<LoginPage />);

      const params = new URLSearchParams(window.location.search);
      expect(params.has('connect')).toBe(false);
      expect(params.get('tab')).toBe('chat');
      expect(window.location.hash).toBe('#done');
      expect((screen.getByTestId('login-username-input') as HTMLInputElement).value).toBe('bob');
      expect((screen.getByTestId('login-password-input') as HTMLInputElement).value).toBe('pw-123');
    });
  });
});
